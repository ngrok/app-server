import type { EvaluatedModuleNode, ModuleRunner } from "vite/module-runner";

/**
 * Makes the next import of `url` run each module again whose current load fails, and each module
 * that imported one. Resolves when each load that already failed is forgotten. A load that still
 * runs is forgotten when it fails.
 *
 * Why: Vite's runner keeps a load that failed until an edit, and a load at listen can fail for a
 * cause that ends before the first request, such as a local service that still starts. Why only
 * those modules: a module that loaded keeps what it opened and its `import.meta.hot.data`, and
 * `clearCache` drops both.
 */
export async function forgetFailedLoads(
	{ evaluatedModules, hmrClient }: ModuleRunner,
	url: string,
): Promise<void> {
	// Why the loads of now, and only those that `url` imports: a load that a request, an edit, or
	// another Vite plugin starts is not one to forget.
	const loads = new Map<EvaluatedModuleNode, Promise<unknown> | undefined>();
	const collect = (node: EvaluatedModuleNode | undefined) => {
		if (node == null || loads.has(node)) {
			return;
		}
		loads.set(node, node.promise);
		for (const id of node.imports) {
			collect(evaluatedModules.getModuleById(id));
		}
	};
	collect(evaluatedModules.getModuleByUrl(url));
	const forget = (node: EvaluatedModuleNode) => {
		// Why the ID check: a full reload replaces the graph, and the hot state at the URL is then the new module's.
		if (
			node.promise == null ||
			node.promise !== loads.get(node) ||
			evaluatedModules.getModuleById(node.id) !== node
		) {
			return;
		}
		evaluatedModules.invalidateModule(node);
		// Why: the runner keeps the hot context of the module, so the next load adds its listeners to
		// those of this load. Vite drops them so when it makes a new context.
		const stale = hmrClient?.ctxToListenersMap.get(node.url);
		for (const [event, listeners] of stale ?? []) {
			const current = [...(hmrClient?.customListenersMap.get(event) ?? [])];
			// Why one at a time: another module can register the same function, and it keeps its own.
			for (const listener of listeners) {
				const index = current.indexOf(listener);
				if (index !== -1) {
					current.splice(index, 1);
				}
			}
			hmrClient?.customListenersMap.set(event, current);
		}
		stale?.clear();
		const hot = hmrClient?.hotModulesMap.get(node.url);
		if (hot != null) {
			hot.callbacks = [];
		}
		// Why its importers: in an import cycle, an importer can load with the exports of this load.
		for (const id of node.importers) {
			const importer = evaluatedModules.getModuleById(id);
			if (importer != null) {
				forget(importer);
			}
		}
	};
	for (const [node, load] of loads) {
		void load?.catch(() => {
			forget(node);
		});
	}
	// Why the timer: the handlers of a load that already failed run before it fires.
	await new Promise((resolve) => {
		setImmediate(resolve);
	});
}
