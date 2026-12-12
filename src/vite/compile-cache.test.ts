import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	realpathSync,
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
	// Why the real path: Node.js gives the real path of the cache, and `/tmp` on macOS is a symbolic link.
	const parent = realpathSync(mkdtempSync(join(tmpdir(), "app-server-compile-cache-")));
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

	it("writes a cache that each user can read, also when the build makes files for its user only", () => {
		const { root, entryFile } = serverBuild();
		// Why the mask: an image build with it makes each directory for its user only, and Node.js
		// writes each file of the cache so with each mask.
		const mask = process.umask(0o077);
		onTestFinished(() => {
			process.umask(mask);
		});

		writeCompileCache(entryFile, warnings());
		const directory = join(root, ".compile-cache");
		const modes = readdirSync(directory, { recursive: true, withFileTypes: true }).map((entry) => ({
			directory: entry.isDirectory(),
			// Why the remainder: the permission bits are the last three octal digits of the mode.
			mode: statSync(join(entry.parentPath, entry.name)).mode % 0o1000,
		}));

		expect(statSync(directory).mode % 0o1000).toBe(0o755);
		expect(modes.some((each) => each.directory)).toBe(true);
		expect(modes.some((each) => !each.directory)).toBe(true);
		expect(modes.filter((each) => each.mode !== (each.directory ? 0o755 : 0o644))).toStrictEqual(
			[],
		);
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

	it("runs no module of the build, so no code of the app runs when the build writes the cache", () => {
		const { root, entryFile } = serverBuild();
		const marker = join(root, "ran.txt");
		// Why each kind: the cache step must run no module-level code, also in a module that the entry
		// imports later, and in one that holds the process open.
		writeFileSync(
			join(root, "adapter.js"),
			adapterSource(
				"first",
				`import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "adapter");\nsetInterval(() => {}, 1_000);\nthrow new Error("DATABASE_URL is not set");`,
			),
		);
		mkdirSync(join(root, "assets"));
		writeFileSync(
			join(root, "assets/lazy#route 100%.js"),
			`import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "lazy");\nexport const lazy = true;\n`,
		);
		const { logger, messages } = warnings();

		writeCompileCache(entryFile, { logger });
		const cached = readdirSync(join(root, ".compile-cache"), { recursive: true });

		expect(messages).toStrictEqual([]);
		expect(existsSync(marker)).toBe(false);
		// Why at least four: the entry, the adapter, the package stand-in is in `node_modules` and
		// does not count, the lazy chunk, and the directory of the Node.js version.
		expect(cached.length).toBeGreaterThanOrEqual(4);
	});

	it("gives a start the compiled code of a chunk that the entry imports later, with a `#` and a `%` in its name", () => {
		const { root, entryFile } = serverBuild();
		mkdirSync(join(root, "assets"));
		writeFileSync(join(root, "assets/lazy#route 100%.js"), "export const lazy = true;\n");

		writeCompileCache(entryFile, warnings());
		const { status, stderr } = spawnSync(
			process.execPath,
			[
				"--input-type=module",
				"--eval",
				'await import("./app-server.js"); const { lazy } = await import("./assets/lazy%23route%20100%25.js"); console.log(lazy);',
			],
			{
				cwd: root,
				env: { PATH: process.env.PATH, NODE_DEBUG_NATIVE: "COMPILE_CACHE" },
				encoding: "utf8",
			},
		);

		expect(status).toBe(0);
		expect(stderr).toMatch(/lazy%23route%20100%25\.js was accepted/u);
	});

	it("warns, and leaves no cache directory, when the process writes no cache", () => {
		const { root, entryFile } = serverBuild();
		// Why: with no `.js` file outside `node_modules`, the process has no module to compile.
		rmSync(join(root, "adapter.js"));
		rmSync(entryFile);
		const { logger, messages } = warnings();

		writeCompileCache(entryFile, { logger });

		expect(messages).toStrictEqual([
			"@ngrok/app-server wrote no compile cache for the server build: The process wrote no file. The server starts as it did without one. To skip this step, set `compileCache: false`.",
		]);
		expect(existsSync(join(root, ".compile-cache"))).toBe(false);
	});

	// Why not as `root`: `root` removes a file from a directory that no user can write.
	it.skipIf(process.getuid?.() === 0)(
		"warns, and lets the build go on, when it cannot remove the cache of an earlier build",
		() => {
			const { root, entryFile } = serverBuild();
			const earlier = join(root, ".compile-cache/earlier");
			mkdirSync(earlier, { recursive: true });
			writeFileSync(join(earlier, "file"), "");
			chmodSync(earlier, 0o555);
			onTestFinished(() => {
				chmodSync(earlier, 0o755);
			});
			const { logger, messages } = warnings();

			writeCompileCache(entryFile, { logger });

			expect(messages).toHaveLength(1);
			expect(messages[0]).toMatch(
				/^@ngrok\/app-server wrote no compile cache for the server build: EACCES.* The server starts as it did without one\./u,
			);
		},
	);
});
