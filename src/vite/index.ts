import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { isBuiltin } from "node:module";
import {
	basename,
	dirname,
	extname,
	isAbsolute,
	join,
	posix,
	relative,
	resolve,
	sep,
} from "node:path";
import { brotliCompressSync, constants, gzipSync } from "node:zlib";
import { getPath } from "hono/utils/url";
import type { Environment, Logger, Plugin, PreviewServer, ResolvedConfig, Rolldown } from "vite";
import {
	BUILD_MANIFEST_FILE,
	DEFAULT_ASSETS_PATH,
	manifestKey,
	SERVER_ENTRY_FILE,
} from "../core/build-manifest.js";
import type { BuildManifest } from "../core/build-manifest.js";
import { CLIENT_ERRORS_PATH_CONSTANT } from "../core/client-error-report.js";
import { checkRequestPath } from "../core/plugin-options.js";
import {
	COPY_ENCODINGS,
	copyName,
	isCompressible,
	MIN_COMPRESS_BYTES,
} from "../core/compression.js";
import type { Encoding } from "../core/compression.js";
import { contentType } from "../core/static-files.js";
import { scriptHashesOf } from "../node/script-hashes.js";
import { node } from "../node/vite.js";
import { reactRouterAdapter, reactRouterRscAdapter } from "../react-router/vite.js";
import { tanstackStartAdapter } from "../tanstack-start/vite.js";
import { writeCompileCache } from "./compile-cache.js";
import { RESOLVED_SERVER_ENTRY_ID, SERVER_ENTRY_ID, serverEntrySource } from "./entry-source.js";
import type { AppServerPluginApi } from "./entry-source.js";
import {
	copyPackages,
	removeUntraced,
	dependencyNames,
	findPackage,
	isNativePackage,
	packageDirectoryOf,
	packageName,
	RESOLVE_CALL,
	readsOwnFiles,
} from "./standalone.js";

/** The Vite environment that runs the server entry when the framework adapter names none. */
const DEFAULT_SERVER_ENVIRONMENT = "ssr";

/** A bare import, such as `react` or `@scope/name/path`: not a path, a `\0` ID, or a `node:` or `virtual:` ID. */
const BARE_IMPORT = /^[\w@][^:]*$/u;

/** The file extensions of a module that Node imports as it is, with no transform by Vite. */
const JAVASCRIPT_EXTENSIONS = new Set(["", ".js", ".mjs", ".cjs"]);

/** The header that turns on Node's header store for a response, so `finish` can read every header. */
const CAPTURE_MARKER = "x-app-server-capture";

/**
 * Headers that describe one transfer, not the resource. The server sets its
 * own, and a cookie must never replay to every visitor. `Vary` is left out
 * because the preview server adds `Vary: Origin` to every response.
 */
const UNCAPTURED_HEADERS = new Set([
	CAPTURE_MARKER,
	"connection",
	"content-encoding",
	"content-length",
	"date",
	"etag",
	"keep-alive",
	"last-modified",
	"set-cookie",
	"transfer-encoding",
	"vary",
]);

/**
 * The build side of a framework adapter. The Vite config imports it, such as
 * `reactRouterAdapter()` from `@ngrok/app-server/react-router/vite`.
 */
export type FrameworkBuild = {
	/**
	 * The Vite ID of the framework's server module, such as
	 * `virtual:react-router/server-build`. A function gets the resolved
	 * config, for a module that the config names, such as the `rsc` entry
	 * of React Router RSC Framework Mode, which an app can replace.
	 */
	serverModule: string | ((config: ResolvedConfig) => string);
	/**
	 * The module whose `runtime` export makes the run side. The server entry
	 * calls `runtime(serverModule, { ...runtimeOptions, mode })`. The call
	 * returns a `FrameworkRuntime`.
	 */
	runtimeModule: string;
	/**
	 * The source of an object literal with more options for `runtime`, such as
	 * a build constant of the framework. The bundler replaces the constants in
	 * it, because the source is part of the server entry.
	 */
	runtimeOptions?: string;
	/**
	 * Content types that `mime` does not know, by file extension, such as
	 * `{ ".data": "text/x-script" }`. Give the `contentTypes` of the run side.
	 * Why: the build writes the compressed copies of each file with a
	 * compressible type. With no copy, the server compresses such a file for
	 * each request.
	 */
	contentTypes?: Readonly<Record<string, string>>;
	/** Whether a preview server runs the framework's prerender pass. */
	isPrerenderPass: (server: PreviewServer) => boolean;
	/**
	 * The Vite environment that runs the server entry: `app-server start`
	 * imports the entry through its runner, and the build writes the entry
	 * into its build. A function gets the resolved config, so one adapter can
	 * serve an app with React Server Components (`"rsc"`) and one without
	 * (`"ssr"`). Each environment with `consumer: "server"` is part of the
	 * server build, whichever one this is.
	 * @default "ssr"
	 */
	serverEnvironment?: string | ((config: ResolvedConfig) => string);
};

/**
 * The build side of a host adapter. The Vite config imports it, such as
 * `node()` from `@ngrok/app-server/node/vite`.
 */
export type HostBuild = {
	/** The module whose `host` export is the run side, a `HostRuntime`. */
	runtimeModule: string;
	/**
	 * The encodings of the compressed copies that the host reads for one file
	 * of the client build. `path` is the URL path of the file, such as
	 * `/assets/app-abc.js`, and `assetsPath` is the URL path of Vite's
	 * `build.assetsDir`. The build writes no other copy of the file. Why: a
	 * host whose output holds only some copies does not pay for the others.
	 * @default each encoding: gzip and brotli
	 */
	copies?: (file: { path: string; assetsPath: string }) => readonly Encoding[];
	/**
	 * Whether the build writes the compile cache of Node.js when the app sets
	 * no `compileCache` option. See the option of `appServer`.
	 * @default true
	 */
	compileCache?: boolean;
	/**
	 * Writes the host's deploy output, such as Vercel's `.vercel/output`. It
	 * runs one time, after the build and the prerender pass. When `appServer`
	 * comes before the framework's plugin, the pass runs after the build. Then
	 * `output` runs after the build, with no prerendered file, and again after
	 * the pass. Why sync: Vite does not wait for the end of that pass.
	 */
	output?: (build: HostOutput) => void;
};

/** What a host's `output` gets: the absolute paths of the build, and Vite's logger. */
export type HostOutput = {
	/** The Vite root. */
	root: string;
	/** The client build, such as `build/client`. */
	clientDirectory: string;
	/** The server entry, such as `build/server/app-server.js`. */
	entryFile: string;
	/**
	 * The directory that holds the build of each server environment, its
	 * `node_modules`, and the server entry, such as `build/server`. A
	 * framework with React Server Components builds two server environments,
	 * such as `dist/rsc` and `dist/ssr`, and this is then their parent, `dist`.
	 * It can hold the client build too.
	 */
	serverDirectory: string;
	/**
	 * The URL path of Vite's `build.assetsDir` in the client build, such as
	 * `/assets/`. Its files have content hashes in their names.
	 */
	assetsPath: string;
	/**
	 * The logger of the Vite build, so Vite's `logLevel` and `customLogger`
	 * apply to what the host prints. After a prerender pass, it is still the
	 * logger of the build, not the logger of the framework's preview server.
	 */
	logger: Pick<Logger, "info" | "warn">;
};

/** Options for {@link appServer}. */
export type AppServerOptions = {
	/**
	 * The framework adapter. When omitted, the plugin finds the React Router or
	 * TanStack Start plugin in the Vite config. It throws when it finds neither
	 * or both.
	 */
	framework?: FrameworkBuild;
	/** The host adapter. Default `node()`. */
	host?: HostBuild;
	/**
	 * The module whose default export is the app from `createServer`, relative
	 * to the Vite root. When omitted, the plugin uses `server.ts`, else
	 * `server.js`, in the Vite root. When neither exists, the server uses its
	 * default plugins. A path that Vite resolves to no module stops
	 * `app-server start` and the build.
	 */
	app?: string;
	/**
	 * How the server build copies the packages that stay external, such as a
	 * native package. The build copies only the files that its modules can
	 * load, as a trace of their imports finds them. A native package and the
	 * packages that it depends on keep each file, and so does a package in
	 * `ssr.external`.
	 */
	externals?: {
		/**
		 * Packages that keep each file, such as a package that reads a file
		 * whose path the trace cannot find.
		 */
		whole?: readonly string[];
		/**
		 * Packages that the build does not copy, such as an optional dependency
		 * that a package loads in a `try`, as `@vercel/og` loads `sharp`. The
		 * server fails when it loads one with no `try`.
		 */
		omit?: readonly string[];
	};
	/**
	 * The path of the endpoint of `errors()`. The plugin writes it into
	 * each build and gives it to the server, so the inline script and the
	 * endpoint use one path. It must start with `/`.
	 * @default "/_app/issues"
	 */
	clientErrorsPath?: string;
	/**
	 * Whether the build writes the compile cache of Node.js for the server
	 * build, into `.compile-cache` next to the server entry, and the entry
	 * reads it. A start of the server then compiles no module that is in the
	 * cache. To write it, a new Node.js process compiles each module of the
	 * server build. It runs none of them, so no code of the app runs in the
	 * build.
	 *
	 * The cache is for the Node.js version, the CPU architecture, and the V8
	 * flags of the build. A server with another one, a build that moved with
	 * no cache, and Bun and Deno compile each module as before, with no error.
	 * @default `true` on the node host. `false` on the vercel host, where no
	 * deploy showed yet that a function reads the cache.
	 */
	compileCache?: boolean;
};

/** The built-in framework adapters, each with the name of the Vite plugin that marks its framework. */
const FRAMEWORKS = [
	// Why not the `react-router` plugin: React Router's child compiler drops that plugin and keeps
	// this one, which serves the server module.
	{ plugin: "react-router:virtual-modules", adapter: reactRouterAdapter },
	{ plugin: "tanstack-react-start:config", adapter: tanstackStartAdapter },
	{ plugin: "react-router/rsc", adapter: reactRouterRscAdapter },
];

/** The adapter of the one built-in framework whose plugin is in the Vite config. */
function detectFramework(plugins: readonly Plugin[]): FrameworkBuild {
	const names = new Set(plugins.map((plugin) => plugin.name));
	const [found, ...others] = FRAMEWORKS.filter(({ plugin }) => names.has(plugin));
	if (found == null) {
		throw new Error(
			"@ngrok/app-server found no React Router, React Router RSC, or TanStack Start plugin in the Vite config. Add the framework's plugin, or pass `framework` to `appServer`.",
		);
	}
	if (others.length > 0) {
		throw new Error(
			`@ngrok/app-server found the plugins of more than one framework in the Vite config: ${[found, ...others].map(({ plugin }) => plugin).join(", ")}. Pass \`framework\` to \`appServer\`.`,
		);
	}
	return found.adapter();
}

/** The absolute path of `server.ts` or `server.js` in `root`, else `undefined` for the default app. */
function defaultApp(root: string): string | undefined {
	return ["server.ts", "server.js"]
		.map((name) => join(root, name))
		.find((path) => existsSync(path));
}

/**
 * The logger of the build whose post step ran, by Vite root. Why in the
 * module: the framework starts its prerender preview with a new instance of
 * this plugin and its own log level, which is `silent` for React Router. So
 * what the host's `output` prints after that pass needs the logger of the build.
 */
const buildLoggers = new Map<string, Logger>();

/** What a host's `output` gets for the build of `config`, whose server entry is in `serverEnvironment`. */
function hostOutput(config: ResolvedConfig, serverEnvironment: string): HostOutput {
	return {
		root: config.root,
		clientDirectory: outDir(config, "client"),
		entryFile: join(outDir(config, serverEnvironment), SERVER_ENTRY_FILE),
		serverDirectory: serverDirectoryOf(config),
		assetsPath: assetsPathOf(config),
		logger: buildLoggers.get(config.root) ?? config.logger,
	};
}

/** The URL path of Vite's `build.assetsDir` in the client build of `config`. */
function assetsPathOf(config: ResolvedConfig): string {
	return urlPathOfAssetsDir(config.environments.client?.build.assetsDir ?? config.build.assetsDir);
}

/**
 * The URL path of Vite's `build.assetsDir`. Why the default for the root: an
 * immutable cache on each file of the client build would keep an old page.
 *
 * @example
 * urlPathOfAssetsDir("blog-assets/build"); // => "/blog-assets/build/"
 */
function urlPathOfAssetsDir(assetsDir: string): string {
	const path = posix.normalize(`/${assetsDir.replaceAll("\\", "/")}/`);
	return path === "/" ? DEFAULT_ASSETS_PATH : path;
}

/** The absolute path of an environment's build output. */
function outDir(config: ResolvedConfig, environment: string): string {
	return resolve(
		config.root,
		config.environments[environment]?.build.outDir ?? config.build.outDir,
	);
}

/**
 * Whether `id` is a JavaScript file, which Node imports from `node_modules`
 * as it is. Why: a plugin can resolve a bare import to a virtual module, and
 * Vite transforms a JSON file or an asset, such as `?raw` on a file with no
 * extension.
 */
function isJavaScriptFile(id: string): boolean {
	return isAbsolute(id) && !id.includes("?") && JAVASCRIPT_EXTENSIONS.has(extname(id));
}

/** The dependency fields of the app's `package.json` that can name a package the server imports. */
const APP_DEPENDENCY_FIELDS = ["dependencies", "optionalDependencies", "devDependencies"];

/** Whether `environment` builds server code, such as `ssr`, or `rsc` of React Server Components. */
function isServerBuild(environment: Pick<Environment, "config" | "mode">): boolean {
	return environment.config.consumer === "server" && environment.mode === "build";
}

/**
 * Whether `path` is inside `directory` and is not `directory`. Why by
 * segment: a directory named `..cache` is inside.
 */
function isBelow(directory: string, path: string): boolean {
	const inside = relative(directory, path);
	return inside !== "" && inside !== ".." && !inside.startsWith(`..${sep}`) && !isAbsolute(inside);
}

/**
 * The directory that holds the build of each server environment of
 * `config`: their nearest shared parent. Each one resolves the packages that
 * stay external from its `node_modules`. It throws when that directory holds
 * the Vite root, because the build would then replace the app's own
 * `node_modules`.
 *
 * @example
 * serverDirectoryOf(config); // => "/app/dist" for "/app/dist/rsc" and "/app/dist/ssr"
 */
function serverDirectoryOf(config: ResolvedConfig): string {
	const directories = Object.entries(config.environments)
		.filter(([, environment]) => environment.consumer === "server")
		.map(([name]) => outDir(config, name));
	const fail = () =>
		new Error(
			`@ngrok/app-server needs the builds of the server environments in one directory below the Vite root ${config.root}, for their shared node_modules. They are in ${directories.join(", ")}. Set each build.outDir in one directory, such as dist/rsc and dist/ssr.`,
		);
	let shared = directories[0] ?? outDir(config, DEFAULT_SERVER_ENVIRONMENT);
	for (const directory of directories) {
		while (directory !== shared && !isBelow(shared, directory)) {
			// Why: two drives on Windows share no directory, and a drive root is its own parent.
			if (dirname(shared) === shared) {
				throw fail();
			}
			shared = dirname(shared);
		}
	}
	// Why strictly below: the build replaces the `node_modules` of this directory.
	if (!isBelow(config.root, shared)) {
		throw fail();
	}
	return shared;
}

/**
 * Makes the server build run with no install. The build bundles each
 * dependency, except the packages that the app keeps external (`ssr.external`
 * or the bundler's `external`), each native package (see `isNativePackage`),
 * each package that reads a file next to its own module (see `readsOwnFiles`),
 * and each package that the bundle shares with a package that the app keeps
 * external: the whole package of an external subpath, and each peer, at each
 * level. Those stay external, so the plugin copies each one, with its
 * dependencies, into `node_modules` in the server build, and then removes each
 * file that the build cannot load (see `removeUntraced`). A package in
 * `ssr.external`, and a package that the app reads at run time, such as
 * through `require.resolve`, keep each file. It also writes a `package.json` there, so Node, Bun, and
 * Deno load the build as ES modules and find that `node_modules`.
 */
function standalone({ whole = [], omit = [] }: AppServerOptions["externals"] = {}): Plugin {
	/**
	 * What the build of each server environment found, by its name. Why one for
	 * each: a framework can build its server environments at one time.
	 */
	const environments = new Map<string, EnvironmentPackages>();
	/** The record of the server environment `name`, new for each build of it. */
	const packagesOf = (name: string): EnvironmentPackages => {
		let packages = environments.get(name);
		if (packages == null) {
			packages = {
				readByApp: new Set(),
				externals: new Map(),
				shared: new Set(),
				inBundle: new Set(),
				found: new Map(),
			};
			environments.set(name, packages);
		}
		return packages;
	};
	/** Why: each server build writes the shared `node_modules`, so one write runs at a time. */
	let copying: Promise<void> = Promise.resolve();
	const natives = new Map<string, boolean>();
	// Why: many packages share one dependency, and each search reads its whole directory.
	const scans = new Map<string, boolean>();
	const isNative = (directory: string): boolean => {
		const native = natives.get(directory) ?? isNativePackage(directory, scans);
		natives.set(directory, native);
		return native;
	};
	// Why: many modules import one package, and each check reads the file.
	const ownFiles = new Map<string, boolean>();
	// Why `existsSync`: another plugin can give a module that is not on disk.
	const readsOwnFile = (file: string): boolean => {
		const reads = ownFiles.get(file) ?? (existsSync(file) && readsOwnFiles(file));
		ownFiles.set(file, reads);
		return reads;
	};
	/**
	 * Whether the bundled module `file` of package `name` must stay external:
	 * the package is native, or `file` reads a file next to it. Then the
	 * package and each of its peers stay external, so the bundle shares them.
	 */
	const staysExternal = (
		{ name, file, directory }: { name: string; file: string; directory: string | undefined },
		{ inBundle, shared }: EnvironmentPackages,
		logger: Environment["logger"],
	): boolean => {
		const native = directory != null && isNative(directory);
		if (directory == null || (!native && !readsOwnFile(file))) {
			inBundle.add(name);
			return false;
		}
		const group = withPeers([{ name, from: directory }]);
		const held = [...group].find((peer) => inBundle.has(peer));
		// Why bundle it: a second copy of a peer, such as `react`, breaks more than a lost file.
		if (held != null && !native) {
			logger.warn(
				`@ngrok/app-server bundles "${name}", but it reads a file next to its own module, so the server can fail when it reads that file. The bundle already holds "${held}", so "${name}" cannot stay external alone. Add "${name}" to \`ssr.external\`.`,
			);
			inBundle.add(name);
			return false;
		}
		for (const peer of group) {
			shared.add(peer);
		}
		return true;
	};
	return {
		name: "@ngrok/app-server:standalone",
		// Why `pre`: Vite's resolver runs before a plugin with no `enforce`, so that plugin cannot keep
		// a native package out of the bundle.
		enforce: "pre",
		// Why this hook: Vite gives it each environment with the app's `ssr` options in it, also an
		// environment that a framework's plugin adds, such as `rsc`.
		configEnvironment: (name, environment, { command }) => {
			const consumer = environment.consumer ?? (name === "client" ? "client" : "server");
			// Why a build only: in development, Vite loads each dependency from `node_modules`. Why not
			// with the app's value: Vite merges `true` over a list, and `noExternal: true` wins over
			// `external: true`, so the app's value then has no effect.
			return command === "build" &&
				consumer === "server" &&
				environment.resolve?.noExternal == null &&
				environment.resolve?.external !== true
				? { resolve: { noExternal: true } }
				: undefined;
		},
		buildStart() {
			if (!isServerBuild(this.environment)) {
				return;
			}
			// Why clear the caches: a watch build can see a changed package. Another server build
			// that runs at this time only reads its answers again.
			natives.clear();
			scans.clear();
			ownFiles.clear();
			environments.delete(this.environment.name);
			const { externals, readByApp, shared } = packagesOf(this.environment.name);
			const { resolve: resolveOptions, build, root } = this.environment.config;
			const kept = [
				...(resolveOptions.external === true ? [] : resolveOptions.external),
				...[build.rolldownOptions.external].flat(),
			];
			const names = kept.flatMap((id) =>
				typeof id === "string" && BARE_IMPORT.test(id) ? [packageName(id)] : [],
			);
			const patterns = kept.filter(
				(id): id is Exclude<typeof id, string | undefined> => id != null && typeof id !== "string",
			);
			// Why the app's dependencies: the bundler never shows the plugin an import that a `RegExp` or
			// a function keeps external, so the build must find their peers before it bundles.
			const matched =
				patterns.length === 0 || !existsSync(join(root, "package.json"))
					? []
					: dependencyNames(root, APP_DEPENDENCY_FIELDS).filter((name) =>
							patterns.some((pattern) => matchesExternal(pattern, name)),
						);
			// Why with no import: the app can read a file of a package at run time, such as through
			// `require.resolve`.
			for (const name of names) {
				const directory = findPackage(name, root);
				if (directory != null) {
					externals.set(name, directory);
					readByApp.add(name);
				}
			}
			for (const name of withPeers(
				[...names, ...matched].map((dependency) => ({ name: dependency, from: root })),
			)) {
				shared.add(name);
			}
		},
		resolveId: {
			filter: { id: BARE_IMPORT },
			async handler(source, importer, options) {
				if (!isServerBuild(this.environment) || isBuiltin(source)) {
					return null;
				}
				const packages = packagesOf(this.environment.name);
				const { externals, shared } = packages;
				const resolved = await this.resolve(source, importer, { ...options, skipSelf: true });
				const bundled = resolved?.external === false;
				if (resolved == null || (bundled && !isJavaScriptFile(resolved.id))) {
					return resolved;
				}
				const name = packageName(source);
				// Why the resolved file first: Vite can pick another copy than Node, such as for
				// `resolve.dedupe`.
				const directory =
					(bundled ? packageDirectoryOf(resolved.id, name) : undefined) ??
					findPackage(
						name,
						importer != null && isAbsolute(importer)
							? dirname(importer)
							: this.environment.config.root,
					);
				if (
					bundled &&
					!shared.has(name) &&
					!staysExternal({ name, file: resolved.id, directory }, packages, this.environment.logger)
				) {
					return resolved;
				}
				const known = externals.get(name);
				if (known != null && directory != null && known !== directory) {
					throw new Error(
						`@ngrok/app-server found two copies of "${name}" that stay external, and the server build can hold one: ${known} and ${directory}. Install one version of "${name}".`,
					);
				}
				externals.set(name, known ?? directory);
				return bundled ? { id: source, external: true } : resolved;
			},
		},
		transform: {
			// Why only the app's code: a package that resolves a file of another package at run time,
			// such as an optional binary, would copy a large package that the server never reads.
			filter: {
				id: { exclude: /[\\/]node_modules[\\/]/u },
				code: /\b(?:require|import\.meta)\.resolve\(/u,
			},
			handler(code, id) {
				if (!isServerBuild(this.environment)) {
					return null;
				}
				const { externals, readByApp } = packagesOf(this.environment.name);
				// Why: the server reads a file of the package at run time, so the build must hold the package.
				for (const { groups } of code.matchAll(RESOLVE_CALL)) {
					const source = groups?.source ?? "";
					const name = packageName(source);
					const directory =
						BARE_IMPORT.test(source) && !isBuiltin(source) && !externals.has(name)
							? findPackage(name, isAbsolute(id) ? dirname(id) : this.environment.config.root)
							: undefined;
					// Why only a package it finds: the module-graph pass in `writeBundle` can find it from another importer.
					if (directory != null) {
						externals.set(name, directory);
					}
					if (BARE_IMPORT.test(source) && !isBuiltin(source)) {
						readByApp.add(name);
					}
				}
				return null;
			},
		},
		async writeBundle() {
			if (!isServerBuild(this.environment)) {
				return;
			}
			const packages = packagesOf(this.environment.name);
			const { externals } = packages;
			// Why: the bundler does not call `resolveId` for a package in its own `external` option. Why
			// from the importer: with pnpm, only the importer's `node_modules` holds its dependencies.
			for (const importer of this.getModuleIds()) {
				const info = this.getModuleInfo(importer);
				for (const id of [...(info?.importedIds ?? []), ...(info?.dynamicallyImportedIds ?? [])]) {
					const name = packageName(id);
					if (BARE_IMPORT.test(id) && !isBuiltin(id) && !externals.has(name)) {
						externals.set(
							name,
							findPackage(
								name,
								isAbsolute(importer) ? dirname(importer) : this.environment.config.root,
							),
						);
					}
				}
			}
			const config = this.environment.getTopLevelConfig();
			const directory = serverDirectoryOf(config);
			for (const [name, source] of externals) {
				if (source == null) {
					this.environment.logger.warn(
						`@ngrok/app-server cannot find "${name}", which stays external, so the server build does not hold it. The server fails if it imports "${name}".`,
					);
				} else {
					packages.found.set(name, source);
				}
			}
			const { logger } = this.environment;
			const write = async (): Promise<void> => {
				await writeServerPackages(config, directory, logger);
			};
			// Why a chain: the write of one build reads what each other build found, and must not run
			// inside the write of another.
			const written = copying.then(write);
			copying = written.catch(() => {});
			await written;
		},
	};

	/**
	 * Copies the external packages that each finished server build found into
	 * the one `node_modules` in `directory`, and removes each file that no
	 * server build loads.
	 */
	async function writeServerPackages(
		config: ResolvedConfig,
		directory: string,
		logger: Environment["logger"],
	): Promise<void> {
		const found = new Map<string, string>();
		const kept = new Set(whole);
		for (const build of environments.values()) {
			for (const [name, source] of build.found) {
				const known = found.get(name);
				if (known != null && known !== source) {
					throw new Error(
						`@ngrok/app-server found two copies of "${name}" that stay external in two server builds, and their shared node_modules can hold one: ${known} and ${source}. Install one version of "${name}".`,
					);
				}
				found.set(name, source);
			}
			for (const name of build.readByApp) {
				kept.add(name);
			}
		}
		const target = join(directory, "node_modules");
		rmSync(target, { recursive: true, force: true });
		const copied = copyPackages(found, target, { omit: new Set(omit) });
		// Why each server build and not the whole directory: it can hold the client build.
		const builds = Object.entries(config.environments)
			.filter(([, environment]) => environment.consumer === "server")
			.map(([name]) => outDir(config, name))
			.filter((build) => existsSync(build));
		await removeUntraced(directory, copied, {
			whole: ({ name, source }) => kept.has(name) || isNative(source),
			builds,
		});
		writeFileSync(join(directory, "package.json"), `${JSON.stringify({ type: "module" })}\n`);
		if (found.size > 0) {
			logger.info(
				`@ngrok/app-server copied the external packages ${[...found.keys()].join(", ")}, with the files of their dependencies that the server build loads, into ${target}.`,
			);
		}
	}
}

/** What the build of one server environment found about its packages. */
type EnvironmentPackages = {
	/** Packages that the app can read any file of at run time. */
	readByApp: Set<string>;
	/** Packages that stay external, with the directory of each. Why one each: two copies cannot share one `node_modules`. */
	externals: Map<string, string | undefined>;
	/** Packages that the bundle and an external package share one copy of, such as `react`. */
	shared: Set<string>;
	/** Packages in the bundle. Why: one that stays external after the bundle holds its peer gets a second copy. */
	inBundle: Set<string>;
	/** The externals that the build found on disk, after its bundle is written. */
	found: Map<string, string>;
};

/**
 * Whether the app's `RegExp` or function external keeps the package `name`
 * external. Why `false` when the function throws: the build calls it with no
 * importer, and a function that reads the importer can throw.
 */
function matchesExternal(
	pattern: RegExp | ((id: string, importer: string | undefined, isResolved: boolean) => unknown),
	name: string,
): boolean {
	if (typeof pattern !== "function") {
		return name.search(pattern) !== -1;
	}
	try {
		return pattern(name, undefined, false) === true;
	} catch {
		return false;
	}
}

/**
 * Each package of `start` and each of its peers, at each level. Why each
 * level: a peer can have peers, such as `react` for `react-router`.
 */
function withPeers(start: { name: string; from: string }[]): Set<string> {
	const names = new Set<string>();
	const queue = [...start];
	for (const { name, from } of queue) {
		const directory = names.has(name) ? undefined : findPackage(name, from);
		names.add(name);
		if (directory != null) {
			for (const peer of dependencyNames(directory, ["peerDependencies"])) {
				queue.push({ name: peer, from: directory });
			}
		}
	}
	return names;
}

/**
 * `.app-server.json` while the build runs. The client build writes
 * `incomplete`, and the post step of `appServer` removes it. Why: the
 * framework starts its prerender pass with a new instance of this plugin, so
 * the file tells that instance whether the post step still comes.
 */
type DraftManifest = BuildManifest & { incomplete?: true | undefined };

/** Writes `.app-server.json` into the client build. */
function writeBuildManifest(clientDirectory: string, manifest: DraftManifest): void {
	mkdirSync(clientDirectory, { recursive: true });
	writeFileSync(
		join(clientDirectory, BUILD_MANIFEST_FILE),
		`${JSON.stringify(manifest, null, "\t")}\n`,
	);
}

/**
 * Writes the build ID and the script hashes of the client build
 * ({@link scriptHashesOf}) into `.app-server.json`, removes `incomplete`, and
 * keeps the rest of the file. Why the script hashes of each build: a build
 * with no prerender pass can have HTML files, such as `public/offline.html`.
 */
function completeBuildManifest(clientDirectory: string, buildId: string | undefined): void {
	if (!existsSync(clientDirectory)) {
		return;
	}
	const path = join(clientDirectory, BUILD_MANIFEST_FILE);
	const recorded: unknown = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : undefined;
	writeBuildManifest(clientDirectory, {
		prerendered: [],
		headers: {},
		...(typeof recorded === "object" && recorded != null ? recorded : {}),
		...(buildId == null ? {} : { buildId }),
		scriptHashes: scriptHashesOf(clientDirectory),
		// Why `undefined`: JSON leaves out a field with no value.
		incomplete: undefined,
	});
}

/**
 * The ID of a client build: a hash of the name and the content of each file
 * in its bundle. Why the bundle: it is the code that an open tab runs, so the
 * ID changes when that code changes, and not for a change to the server, a
 * `public/` file, or a prerendered page. Why the content, not the file
 * names: a name has a content hash only when the output names ask for one.
 */
function bundleBuildId(bundle: Rolldown.OutputBundle): string {
	const hash = createHash("sha256");
	// Why `<`, not `localeCompare`: the order of `localeCompare` changes with the locale of the
	// machine, so two machines would give one bundle two IDs.
	for (const file of Object.values(bundle).toSorted((first, second) =>
		first.fileName < second.fileName ? -1 : 1,
	)) {
		hash.update(`${file.fileName}\0`);
		hash.update(file.type === "chunk" ? file.code : file.source);
		hash.update("\0");
	}
	// Why 16 hex digits: 64 bits keep two builds apart, and the ID goes in each document's headers.
	return hash.digest("hex").slice(0, 16);
}

/** The path of each file under `directory` that is not a dotfile, in code unit order. */
function filesIn(directory: string): string[] {
	if (!existsSync(directory)) {
		return [];
	}
	return readdirSync(directory, { recursive: true, withFileTypes: true })
		.filter((entry) => entry.isFile() && !entry.name.startsWith("."))
		.map((entry) => relative(directory, join(entry.parentPath, entry.name)).split(sep).join("/"))
		.toSorted();
}

/** The client build, as its `writeBundle` hook saw it. */
type ClientBuild = {
	/** The {@link bundleBuildId} of the client bundle. */
	bundleId: string;
	/** The assets directory of the client build, such as `build/client/assets`. */
	assetsDirectory: string;
	/** The files in the assets directory ({@link filesIn}) after the client build wrote its bundle. */
	assets: ReadonlySet<string>;
};

/**
 * The ID of the whole build: the {@link bundleBuildId} of the client bundle,
 * with the name and the content of each file that a later build step added to
 * the assets directory. Why: React Router writes its route manifest
 * (`assets/manifest-*.js`) during the server build, and a route change, such
 * as a new path for one module, can keep the client bundle the same.
 */
function appBuildId({ bundleId, assetsDirectory, assets }: ClientBuild): string {
	const added = filesIn(assetsDirectory).filter((file) => !assets.has(file));
	if (added.length === 0) {
		return bundleId;
	}
	const hash = createHash("sha256").update(bundleId);
	for (const file of added) {
		hash.update(`\0${file}\0`);
		hash.update(readFileSync(join(assetsDirectory, file)));
	}
	return hash.digest("hex").slice(0, 16);
}

/**
 * The `buildId`, the `assetsPath`, and `incomplete` of the build manifest
 * that the client build wrote. Why keep them: the prerender pass runs after
 * the client build, which knows them.
 */
function clientBuildFields(
	clientDirectory: string,
): Pick<DraftManifest, "buildId" | "assetsPath" | "incomplete"> {
	const path = join(clientDirectory, BUILD_MANIFEST_FILE);
	const manifest: unknown = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : undefined;
	if (typeof manifest !== "object" || manifest == null) {
		return {};
	}
	return {
		...("buildId" in manifest && typeof manifest.buildId === "string"
			? { buildId: manifest.buildId }
			: {}),
		...("assetsPath" in manifest && typeof manifest.assetsPath === "string"
			? { assetsPath: manifest.assetsPath }
			: {}),
		...("incomplete" in manifest && manifest.incomplete === true ? { incomplete: true } : {}),
	};
}

/**
 * Records each 2xx path and the headers of each non-document response while
 * the framework's prerender pass runs. It writes them to `.app-server.json` in
 * the client build when the preview server closes. When the post step of the
 * build ran before the pass, it also does the work of that step for the files
 * of the pass: the script hashes, the copies (see {@link writeAllCopies}), and
 * `afterPass`.
 */
function capture(
	server: PreviewServer,
	{ afterPass, ...copies }: Omit<CopyOptions, "changedSince"> & { afterPass: () => void },
): void {
	const clientDirectory = outDir(server.config, "client");
	const started = Date.now();
	const paths = new Set<string>();
	const headers: BuildManifest["headers"] = {};
	server.middlewares.use((request, response, next) => {
		// Why `getPath`: the static stages look a file up by Hono's decoded path, such as `/café.json`.
		const pathname = getPath(new Request(new URL(request.url ?? "/", "http://localhost")));
		// Why: Node keeps the headers that `writeHead` gets readable only when a header was set first.
		response.setHeader(CAPTURE_MARKER, "1");
		response.once("finish", () => {
			if (response.statusCode < 200 || response.statusCode >= 300) {
				return;
			}
			const key = manifestKey(pathname);
			paths.add(key);
			// Why skip documents: the framework sets their headers for each request (a nonce, the
			// host), so the headers of the build's request are wrong for every other one.
			if (String(response.getHeader("content-type") ?? "").startsWith("text/html")) {
				return;
			}
			const recorded: Record<string, string> = {};
			for (const [name, value] of Object.entries(response.getHeaders())) {
				// Why skip index names: after a `setHeader`, Node stores a flat header array from
				// `writeHead`, as TanStack Start's preview server sends, under its indexes too.
				if (!UNCAPTURED_HEADERS.has(name) && !/^\d+$/u.test(name) && value != null) {
					recorded[name] = Array.isArray(value) ? value.join(", ") : String(value);
				}
			}
			headers[key] = recorded;
		});
		next();
	});
	// Why sync: Vite does not wait for this listener.
	server.httpServer.once("close", () => {
		const recorded = clientBuildFields(clientDirectory);
		// Why: with `incomplete`, the post step of the build comes after this pass, and it does this
		// work for each file. Without it, that step ran before this pass, as it does when `appServer`
		// comes before the framework's plugin.
		const afterPostStep = recorded.incomplete !== true;
		writeBuildManifest(clientDirectory, {
			...recorded,
			prerendered: [...paths].toSorted(),
			headers: Object.fromEntries(
				Object.entries(headers).toSorted(([first], [second]) => first.localeCompare(second)),
			),
			scriptHashes: afterPostStep ? scriptHashesOf(clientDirectory) : {},
		});
		if (afterPostStep) {
			// Why each file that the pass changed, not each path: a path does not name its file, as
			// TanStack Start can write `/page` to `page.html`. Why 2 s early: a file system can keep the
			// modification time in steps of 1 or 2 s.
			writeAllCopies(clientDirectory, { ...copies, changedSince: started - 2000 });
			afterPass();
		}
	});
}

/**
 * The brotli quality of the copies. Why 9, not the highest (11): on a docs
 * build with 70 MB of text, 11 adds 46 s to the build and 9 adds 0.6 s. The
 * copies of 9 are 9% larger, and still 25% smaller than the gzip copies.
 */
const BROTLI_QUALITY = 9;

/** Which compressed copies the build writes. */
type CopyOptions = {
	/** The framework's content types, as the server reads them. */
	contentTypes: FrameworkBuild["contentTypes"];
	/** The encodings of the copies that the host reads for the file at a URL path. */
	encodingsOf: (path: string) => readonly Encoding[];
	/** Only for a file that changed at or after this time, in milliseconds since the epoch. */
	changedSince?: number;
};

/**
 * The bytes of the file at `path` when the server compresses the file: a
 * compressible type of 1 KiB or more. `contentTypes` are the framework's
 * types, as the server reads them.
 */
function compressibleBytes(
	path: string,
	contentTypes: Readonly<Record<string, string>>,
): Uint8Array | undefined {
	if (
		!isCompressible(contentType(path, contentTypes)) ||
		statSync(path, { throwIfNoEntry: false })?.isFile() !== true
	) {
		return undefined;
	}
	const bytes = readFileSync(path);
	return bytes.byteLength < MIN_COMPRESS_BYTES ? undefined : bytes;
}

/** `copy` when it is smaller than `source`. */
function ifSmaller(copy: Uint8Array, source: Uint8Array): Uint8Array | undefined {
	return copy.byteLength < source.byteLength ? copy : undefined;
}

/**
 * Writes the compressed copies (`.<file>.gz` and `.<file>.br`) of the file at
 * `path` when the server compresses the file ({@link compressibleBytes}). It
 * writes only the `encodings`, and a copy only when it is smaller: the gzip
 * copy than the file, and the brotli copy than the gzip copy. With no gzip in
 * `encodings`, it writes the brotli copy when it is smaller than the file.
 * Else it removes an old copy, so a copy from an earlier build never replaces
 * a changed file.
 */
function writeCopies(
	path: string,
	{
		contentTypes,
		encodings,
	}: { contentTypes: Readonly<Record<string, string>>; encodings: readonly Encoding[] },
): void {
	const bytes = encodings.length === 0 ? undefined : compressibleBytes(path, contentTypes);
	// Why the highest gzip level: the build compresses each file once, and each response sends fewer bytes.
	const gzip =
		bytes != null && encodings.includes("gzip")
			? ifSmaller(gzipSync(bytes, { level: constants.Z_BEST_COMPRESSION }), bytes)
			: undefined;
	const brotli =
		bytes != null && encodings.includes("br") && (gzip != null || !encodings.includes("gzip"))
			? ifSmaller(
					brotliCompressSync(bytes, {
						params: {
							[constants.BROTLI_PARAM_MODE]: constants.BROTLI_MODE_TEXT,
							[constants.BROTLI_PARAM_QUALITY]: BROTLI_QUALITY,
							[constants.BROTLI_PARAM_SIZE_HINT]: bytes.byteLength,
						},
					}),
					gzip ?? bytes,
				)
			: undefined;
	const copies: readonly (readonly [Encoding, Uint8Array | undefined])[] = [
		["gzip", gzip],
		["br", brotli],
	];
	for (const [encoding, copy] of copies) {
		const copyPath = join(dirname(path), copyName(basename(path), encoding));
		if (copy == null) {
			rmSync(copyPath, { force: true });
		} else {
			writeFileSync(copyPath, copy);
		}
	}
}

/**
 * Runs {@link writeCopies} for each file in the client build, except dotfiles
 * such as the copies, and except a link or a file in a linked directory.
 */
function writeAllCopies(
	clientDirectory: string,
	{ contentTypes = {}, encodingsOf, changedSince }: CopyOptions,
): void {
	if (!existsSync(clientDirectory)) {
		return;
	}
	for (const path of filesInside(clientDirectory)) {
		// Why skip dotfiles: the server never sends one, such as `.app-server.json`.
		if (
			!basename(path).startsWith(".") &&
			(changedSince == null ||
				(statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? 0) >= changedSince)
		) {
			writeCopies(path, {
				contentTypes,
				encodings: encodingsOf(`/${relative(clientDirectory, path).split(sep).join("/")}`),
			});
		}
	}
}

/**
 * The path of each file under `directory`. Why not through a link: a copy goes
 * next to its file, so a file in a linked directory would get its copies in
 * the link's target, outside the client build.
 */
function filesInside(directory: string): string[] {
	return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
		const path = join(directory, entry.name);
		if (entry.isDirectory()) {
			return filesInside(path);
		}
		return entry.isFile() ? [path] : [];
	});
}

/**
 * The Vite plugin for `@ngrok/app-server`. Put it next to the framework's
 * plugin.
 *
 * - It adds the server entry to the server build, such as
 *   `build/server/app-server.js`. The entry bundles the app
 *   (the default export of `app`) with the framework's server module, so the
 *   server gets the app's path aliases and its one copy of the framework.
 *   The framework's own entry does not change. When a runtime runs the entry
 *   as its main module, the entry starts the server.
 * - In a build, it bundles each dependency into the server build. It copies
 *   each package that stays external into `node_modules` in the server build.
 *   So the build directory runs with no install.
 * - After the client build, it writes `.app-server.json` in the client
 *   build with the build ID: a hash of the client bundle. After the build,
 *   it adds the files that the server build wrote to the client's assets
 *   directory, such as React Router's route manifest. The `buildId` plugin
 *   sends the ID.
 * - During the framework's prerender pass, it records each prerendered path
 *   and the headers of each prerendered file that is not an HTML document into
 *   `.app-server.json` in the client build. The `prerendered` plugin replays
 *   the headers. A document's headers depend on its request, so they are not
 *   recorded.
 * - After the build and after the prerender pass, it records the hash of each
 *   inline script of each HTML file in `.app-server.json`, for the
 *   `contentSecurityPolicy` plugin. It also writes a gzip copy (`.<file>.gz`)
 *   and a brotli copy (`.<file>.br`) next to each text file of 1 KiB or more
 *   in the client build, HTML included. The static stages send a copy, so the
 *   server does not compress these files for each request. A host can ask
 *   for fewer copies with `copies` of `HostBuild`, as `vercel()` does.
 *
 * @example
 * // vite.config.ts
 * export default defineConfig({ plugins: [reactRouter(), appServer()] });
 */
export function appServer(options: AppServerOptions = {}): Plugin[] {
	const host = options.host ?? node();
	const { clientErrorsPath } = options;
	const compileCache = options.compileCache ?? host.compileCache ?? true;
	if (clientErrorsPath != null) {
		checkRequestPath({ plugin: "appServer", option: "clientErrorsPath", path: clientErrorsPath });
		// Why: the browser resolves the path, such as `/a/../b` to `/b` and `//host/b` to another
		// host, and Hono decodes a `%`, so the endpoint would get no report.
		if (
			clientErrorsPath.includes("%") ||
			URL.parse(clientErrorsPath, "http://localhost")?.pathname !== clientErrorsPath
		) {
			throw new Error(
				`appServer needs a clientErrorsPath that a browser sends as it is, with no "%", no "." or ".." segment, and no "//" at the start, not ${JSON.stringify(clientErrorsPath)}.`,
			);
		}
	}
	// Why one value: `configResolved` sets each field, so no hook sees a config with no framework.
	let resolved:
		| {
				config: ResolvedConfig;
				framework: FrameworkBuild;
				appModule: string | undefined;
				/** The Vite environment that runs the server entry. */
				serverEnvironment: string;
				/** The Vite ID of the framework's server module. */
				serverModule: string;
		  }
		| undefined;
	let clientBuild: ClientBuild | undefined;
	/** The Vite environment that runs the server entry, also for a hook that runs before `configResolved`. */
	const entryEnvironment = () => resolved?.serverEnvironment ?? DEFAULT_SERVER_ENVIRONMENT;
	/**
	 * The server entry that this build wrote. Why a record, and not a file that
	 * exists: an earlier build can leave an entry, and a build of the client
	 * alone, or with `write: false`, writes none.
	 */
	let serverEntryFile: string | undefined;
	/** The `CopyOptions` of the build of `config`: the types of the framework and the encodings of the host. */
	const copyOptions = (config: ResolvedConfig): CopyOptions => ({
		contentTypes: resolved?.framework.contentTypes,
		encodingsOf: (path) =>
			host.copies?.({ path, assetsPath: assetsPathOf(config) }) ?? COPY_ENCODINGS,
	});
	const postStep: Plugin = {
		name: "@ngrok/app-server:compressed-copies",
		// Why last: the framework prerenders in a `buildApp` hook of an `enforce: "post"` plugin.
		enforce: "post",
		buildApp: {
			order: "post",
			handler: async (builder) => {
				const clientDirectory = outDir(builder.config, "client");
				completeBuildManifest(
					clientDirectory,
					clientBuild == null ? undefined : appBuildId(clientBuild),
				);
				writeAllCopies(clientDirectory, copyOptions(builder.config));
				buildLoggers.set(builder.config.root, builder.config.logger);
				// Why before the output of the host: a host that copies the server build takes the cache too.
				if (compileCache && serverEntryFile != null) {
					writeCompileCache(serverEntryFile, { logger: builder.config.logger });
				}
				host.output?.(hostOutput(builder.config, entryEnvironment()));
			},
		},
	};
	const main: Plugin<AppServerPluginApi> = {
		name: "@ngrok/app-server",
		api: { serverEnvironment: entryEnvironment },
		// Why a `define`: Vite then writes the path into each build, so the server build has it in a
		// prerender pass, which runs with no server entry.
		config: () =>
			clientErrorsPath == null
				? undefined
				: { define: { [CLIENT_ERRORS_PATH_CONSTANT]: JSON.stringify(clientErrorsPath) } },
		configResolved: (config) => {
			const framework = options.framework ?? detectFramework(config.plugins);
			// Why here and not in an adapter: the server serves at "/" with each framework.
			if (config.base !== "/") {
				throw new Error(
					`@ngrok/app-server serves a build at "/" only, and this config has the base "${config.base}".`,
				);
			}
			const { serverEnvironment = DEFAULT_SERVER_ENVIRONMENT } = framework;
			const name =
				typeof serverEnvironment === "function" ? serverEnvironment(config) : serverEnvironment;
			// Why only for a name that the adapter gives: a build of the client alone has no `ssr`.
			if (framework.serverEnvironment != null && config.environments[name]?.consumer !== "server") {
				throw new Error(
					`@ngrok/app-server runs the server entry in the Vite environment "${name}", and this config has no server environment of that name. Its server environments are ${Object.keys(
						config.environments,
					)
						.filter((each) => config.environments[each]?.consumer === "server")
						.join(", ")}.`,
				);
			}
			resolved = {
				config,
				framework,
				appModule:
					options.app == null ? defaultApp(config.root) : resolve(config.root, options.app),
				serverEnvironment: name,
				serverModule:
					typeof framework.serverModule === "function"
						? framework.serverModule(config)
						: framework.serverModule,
			};
		},
		async buildStart() {
			// Why a chunk and not an input: the framework's own entry stays the same, and its prerender
			// preview reads that entry.
			if (isServerBuild(this.environment) && this.environment.name === entryEnvironment()) {
				this.emitFile({ type: "chunk", id: SERVER_ENTRY_ID, fileName: SERVER_ENTRY_FILE });
			}
			// Why here and not `existsSync` in `configResolved`: Vite's resolver adds the extension, so
			// `app: "server"` stays valid. Why not the client build: the app is a server module.
			const appModule = options.app == null ? undefined : resolved?.appModule;
			if (
				appModule != null &&
				(this.environment.mode === "dev" || isServerBuild(this.environment)) &&
				(await this.resolve(appModule)) == null
			) {
				throw new Error(
					`@ngrok/app-server found no module at ${appModule} for the \`app\` option. Give a path from the Vite root, ${resolved?.config.root}.`,
				);
			}
		},
		writeBundle(output, bundle) {
			if (
				isServerBuild(this.environment) &&
				this.environment.name === entryEnvironment() &&
				SERVER_ENTRY_FILE in bundle
			) {
				serverEntryFile = join(
					output.dir ?? outDir(this.environment.config, this.environment.name),
					SERVER_ENTRY_FILE,
				);
			}
			if (this.environment.name === "client") {
				const directory = output.dir ?? outDir(this.environment.config, "client");
				const assetsDirectory = join(directory, this.environment.config.build.assetsDir);
				clientBuild = {
					bundleId: bundleBuildId(bundle),
					assetsDirectory,
					assets: new Set(filesIn(assetsDirectory)),
				};
				writeBuildManifest(directory, {
					buildId: clientBuild.bundleId,
					assetsPath: urlPathOfAssetsDir(this.environment.config.build.assetsDir),
					prerendered: [],
					headers: {},
					scriptHashes: {},
					// Why: the post step of this build completes the file. Until then, a prerender pass
					// leaves the script hashes, the copies, and the host's output to that step.
					incomplete: true,
				});
			}
		},
		renderStart(output) {
			// Why each server build: the server entry uses `import.meta.url`, the CLI loads it as an ES
			// module, and the `package.json` of the server builds makes each `.js` file an ES module.
			if (isServerBuild(this.environment) && output.format !== "es") {
				throw new Error(
					`@ngrok/app-server needs an ES module server build, and this build has the format "${output.format}".`,
				);
			}
		},
		resolveId: (id) => (id === SERVER_ENTRY_ID ? RESOLVED_SERVER_ENTRY_ID : undefined),
		load(id) {
			if (id !== RESOLVED_SERVER_ENTRY_ID || resolved == null) {
				return null;
			}
			const { config, framework, appModule, serverEnvironment, serverModule } = resolved;
			const clientDirectory = outDir(config, "client");
			const serverDirectory = outDir(config, serverEnvironment);
			// Why: the static stages serve each file in the client build, so they would serve the server's
			// code. Why each server environment: each one is part of the server build. Why a build only:
			// development serves no build directory.
			const inClient =
				this.environment.mode === "build"
					? Object.keys(config.environments).find((name) => {
							const build = outDir(config, name);
							return (
								config.environments[name]?.consumer === "server" &&
								(build === clientDirectory || isBelow(clientDirectory, build))
							);
						})
					: undefined;
			if (inClient != null) {
				throw new Error(
					`@ngrok/app-server needs the server build outside the client build, and the build of the "${inClient}" environment is in ${clientDirectory}.`,
				);
			}
			// Why a URL in a build: the build can move, and the client build stays next to it.
			const fromEntry = relative(serverDirectory, clientDirectory).replaceAll("\\", "/");
			return serverEntrySource({
				framework: { ...framework, serverModule },
				host,
				appModule,
				clientErrorsPath,
				// Why a build only: development has no build directory.
				compileCache: compileCache && this.environment.mode === "build",
				clientDirectory:
					this.environment.mode === "build"
						? `new URL(${JSON.stringify(`${fromEntry}/`)}, import.meta.url).href`
						: JSON.stringify(clientDirectory),
			});
		},
		configurePreviewServer: (server) => {
			if (resolved?.framework.isPrerenderPass(server) === true) {
				// Why the preview's config: the framework starts the preview with a new instance of this plugin.
				capture(server, {
					...copyOptions(server.config),
					afterPass: () => host.output?.(hostOutput(server.config, entryEnvironment())),
				});
			}
		},
	};
	return [main, postStep, standalone(options.externals)];
}
