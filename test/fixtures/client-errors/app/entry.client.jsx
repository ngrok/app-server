import { clientErrorsReactRouter } from "@ngrok/app-server/client";
import { hydrateRoot } from "react-dom/client";
import { HydratedRouter } from "react-router/dom";

const clientErrors = clientErrorsReactRouter();

// Why: `test/browsers.ts` reads this list on each page. React reports a hydration error here in
// the commit, before the effects of the page run, so the check needs no wait for a report.
window.recoverableErrors = [];

hydrateRoot(document, <HydratedRouter onError={clientErrors.onError} />, {
	...clientErrors.rootOptions,
	onRecoverableError: (error) => {
		window.recoverableErrors.push(String(error));
		clientErrors.rootOptions.onRecoverableError(error);
	},
});
