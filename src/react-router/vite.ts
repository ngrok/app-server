import type { ResolvedConfig } from "vite";
import type { FrameworkBuild } from "../vite/index.js";
import { CONTENT_TYPES, RSC_CONTENT_TYPES } from "./content-types.js";

/**
 * The build side of the React Router adapter. `appServer` uses it when the
 * Vite config has the React Router plugin, so pass it only to override that.
 *
 * @example
 * appServer({ framework: reactRouterAdapter() });
 */
export function reactRouterAdapter(): FrameworkBuild {
	return {
		serverModule: "virtual:react-router/server-build",
		runtimeModule: "@ngrok/app-server/react-router",
		contentTypes: CONTENT_TYPES,
		// Why this flag: React Router sets it for the preview server of its prerender pass only.
		isPrerenderPass: () => process.env.IS_RR_BUILD_REQUEST === "yes",
	};
}

/**
 * The `rsc` entry of React Router RSC Framework Mode: the app's
 * `app/entry.rsc.tsx`, else React Router's default. React Router names it
 * `index` in the input of the `rsc` environment.
 */
function rscEntry(config: ResolvedConfig): string {
	const input: unknown = config.environments.rsc?.build.rolldownOptions.input;
	if (
		typeof input === "object" &&
		input != null &&
		"index" in input &&
		typeof input.index === "string"
	) {
		return input.index;
	}
	throw new Error(
		"@ngrok/app-server found no `index` input in the rsc environment. Add `unstable_reactRouterRSC()` and `rsc()` to the Vite config.",
	);
}

/**
 * The build side of the adapter for React Router RSC Framework Mode
 * (`unstable_reactRouterRSC()` with `rsc()` from `@vitejs/plugin-rsc`).
 * React Router marks the mode `unstable_`, so this adapter is experimental
 * too. `appServer` uses it when the Vite config has the plugin, so pass it
 * only to override that. The server entry runs in the `rsc` environment and
 * calls the default `fetch` of the `rsc` entry.
 *
 * @example
 * appServer({ framework: reactRouterRscAdapter() });
 */
export function reactRouterRscAdapter(): FrameworkBuild {
	return {
		serverModule: rscEntry,
		serverEnvironment: "rsc",
		runtimeModule: "@ngrok/app-server/react-router/rsc",
		contentTypes: RSC_CONTENT_TYPES,
		// Why this flag: React Router sets it for the preview server of its prerender pass only.
		isPrerenderPass: () => process.env.IS_RR_BUILD_REQUEST === "yes",
	};
}
