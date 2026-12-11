import type { AppServerEntry } from "../core/entry.js";

type ServedApp = { entry: AppServerEntry; pending: number; replaced: boolean };

/** What {@link servedApps} returns. */
type ServedApps = {
	/** Runs `handle` for a request that `entry` serves. */
	serve: <Result>(
		entry: AppServerEntry,
		handle: (entry: AppServerEntry) => Promise<Result>,
	) => Promise<Result>;
	/**
	 * Tracks an entry that loaded with no request, so that its app stops as an
	 * app that took a request does. Why: the module-level code of the entry ran.
	 */
	hold: (entry: AppServerEntry) => void;
	/**
	 * At exit: aborts `shutdownSignal()` and runs the `onShutdown` hooks of each
	 * app still held. Resolves when the hooks finish or pass the deadline.
	 */
	stopAll: () => Promise<void>;
};

/**
 * Tracks the apps that `app-server start` serves. An edit to `server.ts` makes a
 * new app, and the old app's plugins still hold what their `setup` opened.
 * When the last request that the old app took returns, its `onShutdown` hooks
 * run, and the tracker lets go of it. A route edit makes a new entry with the
 * same app, which keeps its plugins.
 */
export function servedApps(): ServedApps {
	let current: ServedApp | undefined;
	const served = new Set<ServedApp>();
	// Why keep the app until its hooks settle: `stopAll` must wait for hooks that already run.
	// `stopPlugins` runs the hooks once, so a second call only waits.
	const retire = async (app: ServedApp) => {
		try {
			await app.entry.stopPlugins();
		} finally {
			served.delete(app);
		}
	};
	return {
		hold: (entry) => {
			if (current == null) {
				current = { entry, pending: 0, replaced: false };
				served.add(current);
			} else if (current.entry.app !== entry.app) {
				// Why: a request took a newer app first, so no request comes for this one.
				void retire({ entry, pending: 0, replaced: true });
			}
		},
		serve: async (entry, handle) => {
			if (current?.entry.app === entry.app) {
				current.entry = entry;
			} else {
				if (current != null) {
					current.replaced = true;
					if (current.pending === 0) {
						void retire(current);
					}
				}
				current = { entry, pending: 0, replaced: false };
				served.add(current);
			}
			const app = current;
			app.pending += 1;
			try {
				return await handle(entry);
			} finally {
				app.pending -= 1;
				if (app.replaced && app.pending === 0) {
					void retire(app);
				}
			}
		},
		stopAll: async () => {
			await Promise.all(
				Array.from(served, async (app) => {
					app.entry.abortShutdownSignal();
					await retire(app);
				}),
			);
		},
	};
}
