// The React Router RSC Framework Mode app for `test/runtimes.ts`. It builds with the built package.
// Why relative imports: Vite bundles this config into `node_modules`, where the package cannot
// import itself by name. Why no `appServer` options: it finds the framework by its plugin.
import { unstable_reactRouterRSC } from "@react-router/dev/vite";
import rsc from "@vitejs/plugin-rsc";
import { vercel } from "../../../dist/vercel-vite.js";
import { appServer } from "../../../dist/vite.js";

export default {
	// Why `info`: `app-server start` prints its URL at this level, and the check reads it.
	logLevel: "info",
	plugins: [
		unstable_reactRouterRSC(),
		rsc(),
		// Why an env switch: `test/runtimes.ts` builds this app once for each host.
		appServer(process.env.APP_SERVER_HOST === "vercel" ? { host: vercel() } : {}),
	],
};
