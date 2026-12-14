import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, readdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Logger } from "vite";
import { COMPILE_CACHE_DIRECTORY } from "./entry-source.js";

/**
 * Compiles each module of the server build at `process.argv[1]` into the
 * compile cache at `process.argv[2]`, and runs none of them.
 *
 * How: for each file, it imports a small module whose first import throws
 * and whose second import is the file. Node.js loads, compiles, and links
 * each module that a module imports before it runs the first of them. It
 * runs them in the order of the imports. So the file compiles, and the throw
 * stops the run before the file starts.
 *
 * - Why a module for each file: a file that does not link, such as one that
 *   imports a package that the build does not have, then costs only its own
 *   cache.
 * - Why `encodeURIComponent`: the source is in a `data:` URL, and a `#` or a
 *   `%` in the name of a file must reach the import as it is.
 * - Why a flush: Node.js writes the cache when the process exits.
 */
const COMPILE_BUILD = [
	'import { readdirSync } from "node:fs";',
	'import { enableCompileCache, flushCompileCache } from "node:module";',
	'import { join } from "node:path";',
	'import { pathToFileURL } from "node:url";',
	"const [serverDirectory, cacheDirectory] = process.argv.slice(1);",
	"enableCompileCache({ directory: cacheDirectory, portable: true });",
	'const stop = "data:text/javascript,throw%200";',
	"for (const entry of readdirSync(serverDirectory, { recursive: true, withFileTypes: true })) {",
	"\tconst file = join(entry.parentPath, entry.name);",
	String.raw`	if (!entry.isFile() || !/\.m?js$/u.test(entry.name) || /[\\/](?:node_modules|\.compile-cache)[\\/]/u.test(file)) {`,
	"\t\tcontinue;",
	"\t}",
	'\tconst source = "import " + JSON.stringify(stop) + "; import " + JSON.stringify(pathToFileURL(file).href) + ";";',
	'\tawait import("data:text/javascript," + encodeURIComponent(source)).catch(() => {});',
	"}",
	"flushCompileCache();",
	"process.exit(0);",
].join("\n");

/**
 * Writes the compile cache of a server build into the directory
 * `.compile-cache` next to its entry, so each start of the server reads the
 * compiled code of the build from it. A new Node.js process compiles each
 * `.js` and `.mjs` file of the build, outside `node_modules`. It runs no
 * module of the build, so no code of the app runs in the build.
 *
 * - The cache is for the Node.js version, the CPU architecture, and the V8
 *   flags of the build. A server with another one reads none of it, and
 *   compiles as it did.
 * - Each user can read the cache. Why: Node.js writes each file for its owner
 *   only, and each directory with the mask of the build, and an image build
 *   often runs as `root` for a server that does not.
 * - When the process writes no cache, or the file system refuses a step, the
 *   build warns and goes on. Why: the server starts without a cache too.
 * - It does nothing on Bun and Deno, which have their own caches.
 *
 * @example
 * writeCompileCache("build/server/app-server.js", { logger: config.logger });
 */
export function writeCompileCache(
	entryFile: string,
	{ logger }: { logger: Pick<Logger, "warn"> },
): void {
	if ("Bun" in globalThis || "Deno" in globalThis) {
		return;
	}
	const serverDirectory = dirname(entryFile);
	const directory = join(serverDirectory, COMPILE_CACHE_DIRECTORY);
	let reason = "The process wrote no file.";
	try {
		// Why first: a cache of an earlier build has files for chunks that are gone.
		rmSync(directory, { recursive: true, force: true });
		spawnSync(
			process.execPath,
			["--input-type=module", "--eval", COMPILE_BUILD, serverDirectory, directory],
			{
				// Why not the variables of the cache: the process then writes to the directory of the build.
				env: {
					...process.env,
					NODE_COMPILE_CACHE: undefined,
					NODE_COMPILE_CACHE_PORTABLE: undefined,
					NODE_COMPILE_CACHE_READONLY: undefined,
					NODE_DISABLE_COMPILE_CACHE: undefined,
				},
				stdio: "ignore",
			},
		);
		const entries = existsSync(directory)
			? readdirSync(directory, { recursive: true, withFileTypes: true })
			: [];
		if (entries.some((entry) => entry.isFile())) {
			chmodSync(directory, 0o755);
			for (const entry of entries) {
				chmodSync(join(entry.parentPath, entry.name), entry.isDirectory() ? 0o755 : 0o644);
			}
			return;
		}
		rmSync(directory, { recursive: true, force: true });
	} catch (error) {
		reason = error instanceof Error ? error.message : String(error);
	}
	logger.warn(
		`@ngrok/app-server wrote no compile cache for the server build: ${reason} The server starts as it did without one. To skip this step, set \`compileCache: false\`.`,
	);
}
