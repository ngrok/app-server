import { CLIENT_ERRORS_PATH_CONSTANT } from "../core/client-error-report.js";
import type { CreateServerOptions } from "../core/create-server.js";
import type { FrameworkBuild, HostBuild } from "./index.js";

/**
 * The directory of the compile cache of a server build, next to its entry.
 * Why a dot directory: no static stage serves it, and a listing of the build hides it.
 */
export const COMPILE_CACHE_DIRECTORY = ".compile-cache";

/**
 * The `api` of the `appServer` Vite plugin, which `app-server start` reads.
 * Why a function: the plugin knows the environment only after Vite resolves
 * the config.
 */
export type AppServerPluginApi = {
	/** The Vite environment that runs the server entry, such as `ssr`. */
	serverEnvironment: () => string;
};

/** The module ID of the server entry that `appServer` generates. */
export const SERVER_ENTRY_ID = "virtual:@ngrok/app-server/entry";
/** What the plugin resolves {@link SERVER_ENTRY_ID} to. Why `\0`: no other plugin then loads or transforms the ID as a file. */
export const RESOLVED_SERVER_ENTRY_ID = `\0${SERVER_ENTRY_ID}`;

/**
 * The `createServer` options that the environment gives the default app: the
 * app of a build with no `server.ts`. `TRUST_FORWARDED_PROTO` is `1` or `0`,
 * and `TRUSTED_PROXY_HOPS` is an integer of 0 or more. No value and an empty
 * value keep the default. Each other value throws, so it stops startup.
 *
 * Why no binding from outside its body: {@link serverEntrySource} writes the
 * source of this function into the server entry, so the entry and the CLI
 * share one parser.
 *
 * @example
 * environmentOptions({ TRUST_FORWARDED_PROTO: "1", TRUSTED_PROXY_HOPS: "2" });
 * // => { trustForwardedProto: true, trustedProxyHops: 2 }
 */
export function environmentOptions(
	env: Readonly<Record<string, string | undefined>>,
): Pick<CreateServerOptions, "trustForwardedProto" | "trustedProxyHops"> {
	const proto = env.TRUST_FORWARDED_PROTO ?? "";
	// Why `JSON.stringify` in each message: it shows a character that a terminal hides, such as the
	// `\r` of a CRLF env file.
	if (proto !== "" && proto !== "0" && proto !== "1") {
		throw new Error(
			`TRUST_FORWARDED_PROTO must be "1" or "0", not ${JSON.stringify(proto)}. Set TRUST_FORWARDED_PROTO=1 to trust X-Forwarded-Proto, or remove the variable.`,
		);
	}
	const hops = env.TRUSTED_PROXY_HOPS ?? "";
	// Why the pattern: `Number` also reads "1e2", "0x10", and a space as a number.
	if (!/^\d*$/u.test(hops) || !Number.isSafeInteger(Number(hops))) {
		throw new Error(
			`TRUSTED_PROXY_HOPS must be an integer of 0 or more, not ${JSON.stringify(hops)}. Set it to the number of proxies in front of the server, such as TRUSTED_PROXY_HOPS=1, or remove the variable.`,
		);
	}
	return { trustForwardedProto: proto === "1", trustedProxyHops: Number(hops) };
}

/** What {@link serverEntrySource} needs. */
type EntrySource = {
	framework: Pick<FrameworkBuild, "runtimeModule" | "runtimeOptions"> & { serverModule: string };
	host: Pick<HostBuild, "runtimeModule">;
	/** The absolute path of the app module, else `undefined` for the default app. */
	appModule: string | undefined;
	/** The source of an expression that gives the client build: a path or a `file:` URL. */
	clientDirectory: string;
	/** The `clientErrorsPath` of the `appServer` Vite plugin, when the app set one. */
	clientErrorsPath?: string | undefined;
	/**
	 * Whether the entry reads its modules from the compile cache that the
	 * build wrote next to it. Only a build sets it: development has no build
	 * directory.
	 */
	compileCache?: boolean | undefined;
};

/**
 * The source of the server entry. When a runtime runs the file as its main
 * module, such as `node build/server/app-server.js`, the entry starts the
 * server. When the CLI imports it, the CLI starts the server.
 *
 * With `compileCache`, the entry first turns on the compile cache of Node.js
 * for the directory `.compile-cache` next to it, when that directory exists.
 * Node.js then reads the compiled code of each module of the build from it.
 * A cache that is missing, that is from another build, or that is from
 * another Node.js version costs a normal compile and no error.
 *
 * @example
 * serverEntrySource({ framework: reactRouterAdapter(), host: node(), appModule: "/app/server.ts", clientDirectory: '"/app/build/client"' });
 */
export function serverEntrySource({
	framework,
	host,
	appModule,
	clientDirectory,
	clientErrorsPath,
	compileCache = false,
}: EntrySource): string {
	const modules = [
		framework.serverModule,
		// Why from the bundle: the CLI calls this export, so the server runs on the bundle's copy of
		// this package and of the framework, the same copies as the app and the routes.
		"@ngrok/app-server",
		framework.runtimeModule,
		host.runtimeModule,
		...(appModule == null ? [] : [appModule]),
	];
	return [
		// Why a namespace: Bun and Deno can lack `enableCompileCache`, and a named import of a missing
		// export stops the load.
		...(compileCache
			? [
					'import { existsSync } from "node:fs";',
					'import * as nodeModule from "node:module";',
					'import { fileURLToPath } from "node:url";',
				]
			: []),
		// Why a global, and first: the copy of `@ngrok/app-server` that the server loads reads it, also
		// when that copy stays external, and no module of the app runs before it.
		...(clientErrorsPath == null
			? []
			: [`globalThis.${CLIENT_ERRORS_PATH_CONSTANT} = ${JSON.stringify(clientErrorsPath)};`]),
		// Why before the imports: React reads `NODE_ENV` when it loads. Why dynamic imports: a static
		// import loads before this line.
		"if (import.meta.main) {",
		'\tprocess.env.NODE_ENV ??= "production";',
		'\tif (typeof process.setSourceMapsEnabled === "function") {',
		"\t\tprocess.setSourceMapsEnabled(true);",
		"\t}",
		"}",
		// Why before the imports: Node.js reads the cache for each module that loads after this call.
		// Why only a directory that exists: a build with no cache then starts as it did, and the
		// server writes nothing into it.
		// Why `portable`: the cache then works after the build moves, such as into a Docker image.
		// Why no `readOnly`: Node.js 26.15 looks for a read-only cache in a directory with the user ID
		// in its name, and a portable cache has none, so a read-only portable cache is never found.
		// Without it, a cache that the process cannot write still reads, and a failed write is silent.
		...(compileCache
			? [
					`const compileCache = fileURLToPath(new URL(${JSON.stringify(COMPILE_CACHE_DIRECTORY)}, import.meta.url));`,
					"if (existsSync(compileCache)) {",
					"\tnodeModule.enableCompileCache?.({ directory: compileCache, portable: true });",
					"}",
				]
			: []),
		`const [serverModule, { createEntry, createServer }, { runtime }, hostModule${appModule == null ? "" : ", { default: app }"}] = await Promise.all([`,
		...modules.map((module) => `\timport(${JSON.stringify(module)}),`),
		"]);",
		// Why the source of the function: the entry runs on the bundle's copy of this package, and
		// that copy exports no parser for the environment.
		...(appModule == null
			? [`const app = createServer((${environmentOptions.toString()})(process.env));`]
			: []),
		`export const appServer = createEntry({`,
		`\tapp,`,
		`\thost: hostModule.host,`,
		`\tclientDirectory: ${clientDirectory},`,
		`\tframework: (mode) => runtime(serverModule, { ${framework.runtimeOptions == null ? "" : `...${framework.runtimeOptions}, `}mode }),`,
		`});`,
		// Why: a serverless host's function file calls the run side through the bundle's copy.
		"export { hostModule };",
		"if (import.meta.main) {",
		"\tawait appServer.start();",
		"}",
	].join("\n");
}
