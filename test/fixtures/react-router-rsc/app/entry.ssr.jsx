import { createFromReadableStream } from "@vitejs/plugin-rsc/ssr";
import { renderToReadableStream } from "react-dom/server.edge";
import {
	unstable_routeRSCServerRequest as routeRSCServerRequest,
	unstable_RSCStaticRouter as RSCStaticRouter,
} from "react-router";
import subResourceIntegrity from "virtual:react-router/unstable_rsc/subresource-integrity";
import { cspNonce } from "@ngrok/app-server/client";

// React Router's default `entry.ssr`, with the CSP nonce of the request. Why the nonce here:
// `routeRSCServerRequest` gives it to React's render and to the inline Flight payload scripts.
export async function generateHTML(request, serverResponse) {
	return await routeRSCServerRequest({
		// The incoming request.
		request,
		nonce: cspNonce(),
		// The response from the RSC server.
		serverResponse,
		// Provide the React Server touchpoints.
		createFromReadableStream,
		// Render the router to HTML.
		async renderHTML(getPayload, options) {
			const payload = await getPayload();
			const formState = payload.type === "render" ? await payload.formState : undefined;

			const bootstrapScriptContent = await import.meta.viteRsc.loadBootstrapScriptContent("index");

			return await renderToReadableStream(<RSCStaticRouter getPayload={getPayload} />, {
				...options,
				bootstrapScriptContent,
				formState,
				importMap: subResourceIntegrity ? { integrity: subResourceIntegrity } : undefined,
				signal: request.signal,
			});
		},
	});
}
