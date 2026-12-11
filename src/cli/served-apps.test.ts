import { setTimeout as sleep } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import { createServer } from "../core/create-server.js";
import { createEntry } from "../core/entry.js";
import type { AppServerEntry } from "../core/entry.js";
import { servedApps } from "./served-apps.js";
import { host } from "../node/index.js";
import { stubFramework } from "../test-server.js";

function entryFor(app = createServer({ plugins: [] })) {
	const entry: AppServerEntry = createEntry({
		app,
		host,
		framework: () => stubFramework(),
	});
	return {
		...entry,
		stopPlugins: vi.fn<() => Promise<void>>(entry.stopPlugins),
		abortShutdownSignal: vi.fn<() => void>(),
	};
}

describe("servedApps", () => {
	it("stops a replaced app's plugins once its pending request returns", async () => {
		const apps = servedApps();
		const old = entryFor();
		const { promise: held, resolve: release } = Promise.withResolvers<string>();
		const pending = apps.serve(old, async () => held);

		await apps.serve(entryFor(), async () => "new app");

		expect(old.stopPlugins).not.toHaveBeenCalled();

		release("old app");
		await pending;

		expect(old.stopPlugins).toHaveBeenCalledTimes(1);
	});

	it("stops a replaced app at once when it has no pending request", async () => {
		const apps = servedApps();
		const old = entryFor();
		await apps.serve(old, async () => "old app");

		await apps.serve(entryFor(), async () => "new app");

		expect(old.stopPlugins).toHaveBeenCalledTimes(1);
	});

	it("keeps the plugins of an app that a route edit gave a new entry", async () => {
		const apps = servedApps();
		const app = createServer({ plugins: [] });
		const first = entryFor(app);
		await apps.serve(first, async () => "first build");

		await apps.serve(entryFor(app), async () => "second build");

		expect(first.stopPlugins).not.toHaveBeenCalled();
	});

	it("at exit, aborts the signal and stops the plugins of the app it still holds", async () => {
		const apps = servedApps();
		const current = entryFor();
		await apps.serve(current, async () => "current app");

		await apps.stopAll();

		expect(current.abortShutdownSignal).toHaveBeenCalledTimes(1);
		expect(current.stopPlugins).toHaveBeenCalledTimes(1);
	});

	it("at exit, aborts the signal and stops the plugins of an app that took no request", async () => {
		const apps = servedApps();
		const loaded = entryFor();
		apps.hold(loaded);

		await apps.stopAll();

		expect(loaded.abortShutdownSignal).toHaveBeenCalledTimes(1);
		expect(loaded.stopPlugins).toHaveBeenCalledTimes(1);
	});

	it("stops an app that took no request when a request comes for a new app", async () => {
		const apps = servedApps();
		const loaded = entryFor();
		apps.hold(loaded);

		await apps.serve(entryFor(), async () => "new app");

		expect(loaded.stopPlugins).toHaveBeenCalledTimes(1);
	});

	it("keeps the app of a request when the same app loads with no request", async () => {
		const apps = servedApps();
		const app = createServer({ plugins: [] });
		const current = entryFor(app);
		await apps.serve(current, async () => "current app");

		apps.hold(entryFor(app));
		await apps.stopAll();

		expect(current.stopPlugins).toHaveBeenCalledTimes(1);
	});

	it("stops an app at once that loads with no request after a request took a newer app", async () => {
		const apps = servedApps();
		const current = entryFor();
		await apps.serve(current, async () => "newer app");
		const late = entryFor();

		apps.hold(late);

		expect(late.stopPlugins).toHaveBeenCalledTimes(1);
		expect(current.stopPlugins).not.toHaveBeenCalled();
	});

	it("keeps an app that still answers a request when it loads with no request after a newer app", async () => {
		const apps = servedApps();
		const app = createServer({ plugins: [] });
		const old = entryFor(app);
		const { promise: held, resolve: release } = Promise.withResolvers<string>();
		const pending = apps.serve(old, async () => held);
		await apps.serve(entryFor(), async () => "newer app");

		apps.hold(entryFor(app));

		expect(old.stopPlugins).not.toHaveBeenCalled();

		release("old app");
		await pending;

		expect(old.stopPlugins).toHaveBeenCalledTimes(1);
	});

	it("at exit, waits for the hooks of an app that loaded after a request took a newer app", async () => {
		const apps = servedApps();
		const { promise: hookFinished, resolve: finishHook } = Promise.withResolvers<undefined>();
		await apps.serve(entryFor(), async () => "newer app");
		apps.hold(
			entryFor(
				createServer({ plugins: [{ name: "slow-hook", onShutdown: async () => hookFinished }] }),
			),
		);

		const stopping = apps.stopAll().then(() => "stopped");
		// Why wait: without the hook, `stopAll` resolves within a few microtasks.
		await sleep(20);

		await expect(Promise.race([stopping, Promise.resolve("pending")])).resolves.toBe("pending");

		finishHook(undefined);

		await expect(stopping).resolves.toBe("stopped");
	});

	it("stops an app at once that loads after the exit began", async () => {
		const apps = servedApps();
		await apps.stopAll();
		const late = entryFor();

		apps.hold(late);

		expect(late.abortShutdownSignal).toHaveBeenCalledTimes(1);
		expect(late.stopPlugins).toHaveBeenCalledTimes(1);
	});

	it("at exit, resolves only when the plugins have stopped", async () => {
		const apps = servedApps();
		const current = entryFor();
		let finishHooks = () => {};
		current.stopPlugins.mockImplementation(
			async () =>
				new Promise<void>((resolve) => {
					finishHooks = resolve;
				}),
		);
		await apps.serve(current, async () => "current app");

		const stopping = apps.stopAll().then(() => "stopped");

		await expect(Promise.race([stopping, Promise.resolve("pending")])).resolves.toBe("pending");

		finishHooks();

		await expect(stopping).resolves.toBe("stopped");
	});

	it("at exit, waits for the hooks of a replaced app that still run", async () => {
		const apps = servedApps();
		const { promise: hookFinished, resolve: finishHook } = Promise.withResolvers<undefined>();
		const old = entryFor(
			createServer({ plugins: [{ name: "slow-hook", onShutdown: async () => hookFinished }] }),
		);
		await apps.serve(old, async () => "old app");
		await apps.serve(entryFor(), async () => "new app");

		expect(old.stopPlugins).toHaveBeenCalledTimes(1);

		const stopping = apps.stopAll().then(() => "stopped");
		// Why wait: without the hook, `stopAll` resolves within a few microtasks.
		await sleep(20);

		await expect(Promise.race([stopping, Promise.resolve("pending")])).resolves.toBe("pending");

		finishHook(undefined);

		await expect(stopping).resolves.toBe("stopped");
	});
});
