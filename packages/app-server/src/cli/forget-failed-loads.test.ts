import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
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

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
	await Promise.all(cleanups.splice(0).map(async (cleanup) => cleanup()));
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
	cleanups.push(async () => {
		await server.close();
		rmSync(root, { recursive: true });
	});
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
				"while (globalThis.forgetFailedLoadsRuns.late == null) await new Promise((resolve) => setTimeout(resolve, 1));",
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

		await forgetFailedLoads(runner, "/entry.js");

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

		await forgetFailedLoads(runner, "/a.js");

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

		await forgetFailedLoads(runner, "/entry.js");
		await runner.import("/entry.js");
		hot.send({ type: "custom", event: "probe" });

		await expect.poll(() => runs()["probe from load 2"]).toBeDefined();
		expect(Object.keys(runs())).toStrictEqual(["entry", "probe from load 2"]);
	});

	it("keeps the HMR listener of a module that loaded when a failed load shares it", async () => {
		const { runner, hot, runs } = await runnerFor({
			"shared.js": 'export const refresh = () => run("refresh");',
			"sibling.js": 'import { refresh } from "./shared.js";\nimport.meta.hot.on("probe", refresh);',
			"entry.js": [
				'import { refresh } from "./shared.js";',
				'import "./sibling.js";',
				'if (run("entry") === 1) {',
				'\timport.meta.hot.on("probe", refresh);',
				'\tthrow new Error("entry fails once");',
				"}",
			].join("\n"),
		});

		await expect(runner.import("/entry.js")).rejects.toThrow("entry fails once");

		await forgetFailedLoads(runner, "/entry.js");
		await runner.import("/entry.js");
		hot.send({ type: "custom", event: "probe" });

		await expect.poll(() => runs().refresh).toStrictEqual([0]);
	});

	it("keeps a module that the entry does not import", async () => {
		const { runner, runs } = await runnerFor({
			"plugin.js": [
				'run("plugin");',
				'await import("./optional.js").catch(() => {});',
				"export const ok = true;",
			].join("\n"),
			"optional.js": 'throw new Error("optional fails");',
			"entry.js": 'if (run("entry") === 1) throw new Error("entry fails once");',
		});
		const plugin = await runner.import("/plugin.js");

		await expect(runner.import("/entry.js")).rejects.toThrow("entry fails once");

		await forgetFailedLoads(runner, "/entry.js");

		await expect(runner.import("/plugin.js")).resolves.toBe(plugin);
		expect(runs().plugin).toStrictEqual([0]);
	});

	it("keeps the HMR listeners of a module that a full reload loaded again", async () => {
		const { runner, hot, runs } = await runnerFor({
			"entry.js": [
				'const late = import("./late.js");',
				"// Why: `late.js` then runs, as a module does that loads beside the one that fails.",
				"while (globalThis.forgetFailedLoadsRuns.late == null) await new Promise((resolve) => setTimeout(resolve, 1));",
				'if (run("entry") === 1) { late.catch(() => {}); throw new Error("entry fails once"); }',
				"await late;",
			].join("\n"),
			"late.js": [
				'const count = run("late");',
				'import.meta.hot.on("probe", () => run("probe from late " + count));',
				"await new Promise((resolve) => setTimeout(resolve, count === 1 ? 100 : 0));",
				'if (count === 1) { run("late failed"); throw new Error("late fails once"); }',
			].join("\n"),
		});

		await expect(runner.import("/entry.js")).rejects.toThrow("entry fails once");

		await forgetFailedLoads(runner, "/entry.js");
		hot.send({ type: "full-reload" });

		await expect.poll(() => runs().late).toStrictEqual([0, 0]);
		await expect.poll(() => runs()["late failed"]).toBeDefined();

		hot.send({ type: "custom", event: "probe" });

		await expect.poll(() => runs()["probe from late 2"]).toBeDefined();
	});

	it("keeps a module that loaded and caught the error of a module it imports", async () => {
		const { runner, runs } = await runnerFor({
			"optional.js": 'throw new Error("optional fails");',
			"service.js": [
				'await import("./optional.js").catch(() => {});',
				'export const opens = run("service");',
			].join("\n"),
			"plugin.js": 'export { opens } from "./service.js";',
			"entry.js": [
				'import "./service.js";',
				'if (run("entry") === 1) throw new Error("entry fails once");',
			].join("\n"),
		});
		await runner.import("/plugin.js");

		await expect(runner.import("/entry.js")).rejects.toThrow("entry fails once");

		await forgetFailedLoads(runner, "/entry.js");

		await expect(runner.import("/entry.js")).resolves.toBeDefined();
		expect(runs().service).toStrictEqual([0]);
	});

	it("lets a module that still runs finish its load before it loads again", async () => {
		const gates = {
			old: Promise.withResolvers<undefined>(),
			resume: Promise.withResolvers<undefined>(),
		};
		Object.assign(globalThis, { forgetFailedLoadsGates: gates });
		const { runner, runs } = await runnerFor({
			"service.js": 'if (run("service") === 1) throw new Error("service fails once");',
			"a.js": [
				'const count = run("a");',
				"const { old, resume } = globalThis.forgetFailedLoadsGates;",
				'try { await import("./service.js"); } catch (error) { await old.promise; throw error; }',
				"if (count === 2) await resume.promise;",
				'await import("./b.js");',
				"export const ok = true;",
			].join("\n"),
			"b.js": 'import "./a.js";',
		});
		const failed = runner.import("/a.js");
		failed.catch(() => {});

		await expect.poll(() => runs().service).toStrictEqual([0]);

		const joined = runner.import("/a.js");
		await forgetFailedLoads(runner, "/a.js");
		gates.old.resolve(undefined);

		await expect(joined).rejects.toThrow("service fails once");
		expect(runs().a).toStrictEqual([0]);

		gates.resume.resolve(undefined);
		const retry = runner.import<{ ok: boolean }>("/a.js");

		await expect(retry).resolves.toMatchObject({ ok: true });
	});
});
