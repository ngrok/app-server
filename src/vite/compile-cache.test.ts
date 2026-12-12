import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { writeCompileCache } from "./compile-cache.js";
import { serverEntrySource } from "./entry-source.js";

/** The adapter stand-in of a build. `hostName` shows which bytes of the module ran. */
function adapterSource(hostName: string, moduleCode = ""): string {
	return `${moduleCode}\nexport const runtime = () => ({});\nexport const host = { name: ${JSON.stringify(hostName)} };\n`;
}

/** Writes a server build with one module, `adapter.js`, and an entry that reads the compile cache. */
function serverBuild(adapter = adapterSource("first")): { root: string; entryFile: string } {
	const parent = mkdtempSync(join(tmpdir(), "app-server-compile-cache-"));
	onTestFinished(() => {
		rmSync(parent, { recursive: true, force: true });
	});
	const root = join(parent, "build");
	const packageDirectory = join(root, "node_modules/@ngrok/app-server");
	mkdirSync(packageDirectory, { recursive: true });
	writeFileSync(
		join(packageDirectory, "package.json"),
		JSON.stringify({ type: "module", exports: "./index.js" }),
	);
	// Why stand-ins: the test reads the host that the entry gives `createEntry`.
	writeFileSync(
		join(packageDirectory, "index.js"),
		"export const createServer = (options) => options;\nexport const createEntry = (entry) => entry;\n",
	);
	writeFileSync(join(root, "package.json"), JSON.stringify({ type: "module" }));
	writeFileSync(join(root, "adapter.js"), adapter);
	const entryFile = join(root, "app-server.js");
	writeFileSync(
		entryFile,
		serverEntrySource({
			framework: { serverModule: "./adapter.js", runtimeModule: "./adapter.js" },
			host: { runtimeModule: "./adapter.js" },
			appModule: undefined,
			clientDirectory: '"build/client"',
			compileCache: true,
		}),
	);
	return { root, entryFile };
}

/** The warnings that a build logs. */
function warnings(): { logger: { warn: (message: string) => void }; messages: string[] } {
	const messages: string[] = [];
	return {
		logger: {
			warn: (message) => {
				messages.push(message);
			},
		},
		messages,
	};
}

/**
 * Imports the entry of the build at `root` in a new Node.js process, as the
 * CLI does. Gives the host of the entry, whether Node.js uses the cache of
 * the build, and whether Node.js took `adapter.js` from the cache.
 */
function importEntry(root: string): {
	status: number | null;
	hostName: unknown;
	usesBuildCache: boolean;
	adapterFromCache: boolean;
} {
	const { status, stdout, stderr } = spawnSync(
		process.execPath,
		[
			"--input-type=module",
			"--eval",
			'import { getCompileCacheDir } from "node:module"; const { appServer } = await import("./app-server.js"); console.log(JSON.stringify({ hostName: appServer.host.name, cacheDirectory: getCompileCacheDir() ?? null }));',
		],
		{
			cwd: root,
			// Why the debug variable: Node.js then names each module that it takes from the cache.
			env: { PATH: process.env.PATH, NODE_DEBUG_NATIVE: "COMPILE_CACHE" },
			encoding: "utf8",
		},
	);
	const printed: unknown = status === 0 ? JSON.parse(stdout.trim().split("\n").at(-1) ?? "{}") : {};
	const { hostName, cacheDirectory } =
		typeof printed === "object" && printed != null
			? (printed as { hostName?: unknown; cacheDirectory?: unknown })
			: {};
	return {
		status,
		hostName,
		// Why a prefix: Node.js adds a directory for its version and the CPU architecture.
		usesBuildCache:
			typeof cacheDirectory === "string" && cacheDirectory.startsWith(join(root, ".compile-cache")),
		adapterFromCache: /adapter\.js was accepted/u.test(stderr),
	};
}

describe("the compile cache of a server build", () => {
	it("gives each start the compiled code of the build, also after the build moves", () => {
		const { root, entryFile } = serverBuild();
		const { logger, messages } = warnings();

		writeCompileCache(entryFile, { logger });
		const moved = `${root}-moved`;
		renameSync(root, moved);
		const start = importEntry(moved);

		expect(messages).toStrictEqual([]);
		expect(start).toStrictEqual({
			status: 0,
			hostName: "first",
			usesBuildCache: true,
			adapterFromCache: true,
		});
	});

	it("writes files that each user can read, so a server that is not the user of the build reads them", () => {
		const { root, entryFile } = serverBuild();

		writeCompileCache(entryFile, warnings());
		const files = readdirSync(join(root, ".compile-cache"), {
			recursive: true,
			withFileTypes: true,
		})
			.filter((entry) => entry.isFile())
			// Why the remainder: the permission bits are the last three octal digits of the mode.
			.map((entry) => statSync(join(entry.parentPath, entry.name)).mode % 0o1000);

		expect(files.length).toBeGreaterThan(0);
		expect(files.filter((mode) => mode !== 0o644)).toStrictEqual([]);
	});

	it("runs the bytes of the build, with no error, when the cache is from another build", () => {
		const { root, entryFile } = serverBuild();

		writeCompileCache(entryFile, warnings());
		writeFileSync(join(root, "adapter.js"), adapterSource("second"));

		expect(importEntry(root)).toStrictEqual({
			status: 0,
			hostName: "second",
			usesBuildCache: true,
			adapterFromCache: false,
		});
	});

	it("starts as it did, and writes nothing into the build, when the build has no cache", () => {
		const { root } = serverBuild();

		const start = importEntry(root);

		expect(start).toStrictEqual({
			status: 0,
			hostName: "first",
			usesBuildCache: false,
			adapterFromCache: false,
		});
		expect(existsSync(join(root, ".compile-cache"))).toBe(false);
	});

	it("replaces the cache of an earlier build", () => {
		const { root, entryFile } = serverBuild();
		const stale = join(root, ".compile-cache/stale");
		mkdirSync(join(root, ".compile-cache"));
		writeFileSync(stale, "an earlier build");

		writeCompileCache(entryFile, warnings());

		expect(existsSync(stale)).toBe(false);
		expect(importEntry(root).adapterFromCache).toBe(true);
	});

	it("warns, and keeps the build going, when the entry throws as it loads", () => {
		const { root, entryFile } = serverBuild(
			adapterSource("first", 'throw new Error("DATABASE_URL is not set");'),
		);
		const { logger, messages } = warnings();

		writeCompileCache(entryFile, { logger });

		expect(messages).toStrictEqual([
			"@ngrok/app-server wrote a compile cache of only the modules that loaded before the server entry threw. Give the build the environment of the app, or set `compileCache: false`.",
		]);
		expect(existsSync(join(root, ".compile-cache"))).toBe(true);
	});

	it("warns, and leaves no cache directory, when the entry does not load in time", () => {
		const { root, entryFile } = serverBuild(
			// Why the timer: it holds the process open, as a connection of the app does.
			adapterSource("first", "setInterval(() => {}, 1_000);\nawait new Promise(() => {});"),
		);
		const { logger, messages } = warnings();

		writeCompileCache(entryFile, { logger, timeoutMs: 400 });

		expect(messages).toStrictEqual([
			"@ngrok/app-server wrote no compile cache: the server entry did not load within 400 ms. The server starts as it did without one. To skip this step, set `compileCache: false`.",
		]);
		expect(existsSync(join(root, ".compile-cache"))).toBe(false);
	});
});
