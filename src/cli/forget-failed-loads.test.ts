import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, isRunnableDevEnvironment } from "vite";
import { afterEach, describe, expect, it } from "vitest";
import { forgetFailedLoads } from "./forget-failed-loads.js";

/** What the modules of a test record. Why a global: Vite's runner evaluates them in this process. */
type Runs = Record<string, number[]>;

declare global {
	var forgetFailedLoadsRuns: Runs;
}

const servers: { close: () => Promise<void> }[] = [];

afterEach(async () => {
	await Promise.all(servers.splice(0).map(async (server) => server.close()));
});

/**
 * Vite's SSR runner for a project of `files`. In a module, `run("name")` records a run of it and
 * returns which run it is, from 1.
 */
async function runnerFor(files: Record<string, string>) {
	globalThis.forgetFailedLoadsRuns = {};
	const root = mkdtempSync(join(tmpdir(), "app-server-forget-"));
	for (const [name, source] of Object.entries(files)) {
		writeFileSync(
			join(root, name),
			`const run = (name) => (globalThis.forgetFailedLoadsRuns[name] ??= []).push(0);\n${source}`,
		);
	}
	const server = await createServer({
		root,
		configFile: false,
		logLevel: "silent",
		server: { middlewareMode: true, ws: false },
	});
	servers.push(server);
	const { ssr } = server.environments;
	if (ssr == null || !isRunnableDevEnvironment(ssr)) {
		throw new Error("Vite's SSR environment cannot run modules.");
	}
	return { runner: ssr.runner, hot: ssr.hot, runs: () => globalThis.forgetFailedLoadsRuns };
}

describe("forgetFailedLoads", () => {
	it("loads again a module that fails after the call, and not a module that loaded", async () => {
		const { runner, runs } = await runnerFor({
			"entry.js": [
				'import "./sibling.js";',
				'const late = import("./late.js");',
				"// Why: `late.js` then runs, as a module does that loads beside the one that fails.",
				"await new Promise((resolve) => setTimeout(resolve, 5));",
				'if (run("entry") === 1) { late.catch(() => {}); throw new Error("entry fails once"); }',
				"await late;",
				"export const ok = true;",
			].join("\n"),
			"sibling.js": 'run("sibling");',
			"late.js": [
				'const count = run("late");',
				"await new Promise((resolve) => setTimeout(resolve, 20));",
				'if (count === 1) { run("late failed"); throw new Error("late fails once"); }',
			].join("\n"),
		});

		await expect(runner.import("/entry.js")).rejects.toThrow("entry fails once");

		await forgetFailedLoads(runner);

		await expect.poll(() => runs()["late failed"]).toBeDefined();

		await expect(runner.import("/entry.js")).resolves.toMatchObject({ ok: true });
		expect(runs()).toStrictEqual({
			entry: [0, 0],
			sibling: [0],
			late: [0, 0],
			"late failed": [0],
		});
	});

	it("gives a module of an import cycle the exports of the new load", async () => {
		const { runner } = await runnerFor({
			"a.js": [
				'import { readA } from "./b.js";',
				'export const generation = run("a");',
				"export { readA };",
				'if (generation === 1) throw new Error("a fails once");',
			].join("\n"),
			"b.js": [
				'import { generation } from "./a.js";',
				"export const readA = () => generation;",
			].join("\n"),
		});

		await expect(runner.import("/a.js")).rejects.toThrow("a fails once");

		await forgetFailedLoads(runner);

		const a = await runner.import<{ generation: number; readA: () => number }>("/a.js");

		expect(a.generation).toBe(2);
		expect(a.readA()).toBe(2);
	});

	it("drops the HMR listeners of a load that failed", async () => {
		const { runner, hot, runs } = await runnerFor({
			"entry.js": [
				'const count = run("entry");',
				'import.meta.hot.on("probe", () => run("probe from load " + count));',
				'if (count === 1) throw new Error("entry fails once");',
			].join("\n"),
		});

		await expect(runner.import("/entry.js")).rejects.toThrow("entry fails once");

		await forgetFailedLoads(runner);
		await runner.import("/entry.js");
		hot.send({ type: "custom", event: "probe" });

		await expect.poll(() => runs()["probe from load 2"]).toBeDefined();
		expect(Object.keys(runs())).toStrictEqual(["entry", "probe from load 2"]);
	});
});
