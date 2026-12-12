import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Logger } from "vite";
import { COMPILE_CACHE_DIRECTORY } from "./entry-source.js";

/** The exit code of {@link LOAD_ENTRY} when the server entry threw. */
const ENTRY_THREW = 3;

/**
 * Loads the server entry at `process.argv[1]`, writes the compile cache, and
 * exits. The entry turns the cache on. It is not the main module, so it
 * starts no server.
 *
 * - Why a flush: Node.js writes the cache when the process exits by itself,
 *   and `process.exit` must come first, because a module of the app can hold
 *   the process open, such as with a timer.
 * - Why the cache also after a throw: the modules that loaded first still help
 *   each start.
 */
const LOAD_ENTRY = [
	'import { flushCompileCache } from "node:module";',
	"let code = 0;",
	"try {",
	"\tawait import(process.argv[1]);",
	"} catch {",
	`\tcode = ${ENTRY_THREW};`,
	"}",
	"flushCompileCache();",
	"process.exit(code);",
].join("\n");

/** How long the build waits for the server entry to load. A longer load gets no cache. */
const LOAD_TIMEOUT_MS = 20_000;

/** The files of `directory`, and of each directory in it. */
function filesIn(directory: string): string[] {
	return readdirSync(directory, { recursive: true, withFileTypes: true })
		.filter((entry) => entry.isFile())
		.map((entry) => join(entry.parentPath, entry.name));
}

/**
 * Writes the compile cache of a server build into the directory
 * `.compile-cache` next to its entry, so each start of the server reads the
 * compiled code of the build from it. It loads the entry in a new Node.js
 * process, which runs the module-level code of the app once, and starts no
 * server.
 *
 * - The cache is for the Node.js version and the CPU architecture of the
 *   build. Another version or architecture reads none of it, and compiles as
 *   it did.
 * - Each user can read the cache. Why: Node.js writes each file for its owner
 *   only, and an image build often runs as `root` for a server that does not.
 * - An entry that throws when it loads gets a cache of the modules that
 *   loaded first, and a warning. An entry that does not load within
 *   `timeoutMs` gets no cache, and a warning. The build goes on in each case.
 * - It does nothing on Bun and Deno, which have their own caches.
 *
 * @example
 * writeCompileCache("build/server/app-server.js", { logger: config.logger });
 */
export function writeCompileCache(
	entryFile: string,
	{ logger, timeoutMs = LOAD_TIMEOUT_MS }: { logger: Pick<Logger, "warn">; timeoutMs?: number },
): void {
	if ("Bun" in globalThis || "Deno" in globalThis) {
		return;
	}
	const directory = join(dirname(entryFile), COMPILE_CACHE_DIRECTORY);
	// Why first: a cache of an earlier build has files for chunks that are gone.
	rmSync(directory, { recursive: true, force: true });
	// Why: the entry turns the cache on only for a directory that exists.
	mkdirSync(directory, { recursive: true });
	const { status, error } = spawnSync(
		process.execPath,
		["--input-type=module", "--eval", LOAD_ENTRY, pathToFileURL(entryFile).href],
		{
			// Why not the variables of the cache: the entry chooses the directory and the mode, as it
			// does when the server starts.
			env: {
				...process.env,
				NODE_ENV: "production",
				NODE_COMPILE_CACHE: undefined,
				NODE_DISABLE_COMPILE_CACHE: undefined,
			},
			stdio: "ignore",
			timeout: timeoutMs,
		},
	);
	const files = error == null ? filesIn(directory) : [];
	if (files.length === 0) {
		rmSync(directory, { recursive: true, force: true });
		logger.warn(
			`@ngrok/app-server wrote no compile cache: the server entry ${error == null ? "gave no modules to cache" : `did not load within ${timeoutMs} ms`}. The server starts as it did without one. To skip this step, set \`compileCache: false\`.`,
		);
		return;
	}
	if (status === ENTRY_THREW) {
		logger.warn(
			"@ngrok/app-server wrote a compile cache of only the modules that loaded before the server entry threw. Give the build the environment of the app, or set `compileCache: false`.",
		);
	}
	for (const file of files) {
		chmodSync(file, 0o644);
	}
}
