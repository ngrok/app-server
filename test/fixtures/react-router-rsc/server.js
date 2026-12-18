import { createServer, defaultPlugins, jsonSink } from "@ngrok/app-server";

// Why a CSP: the check sees that each script of a rendered page gets the nonce of the header.
export default createServer({
	// Why JSON: in `app-server start`, the check reads the access log line of each page.
	logger: jsonSink(),
	plugins: defaultPlugins({
		contentSecurityPolicy: {
			policy: ({ scriptSrc }) => `script-src ${scriptSrc}; object-src 'none'; base-uri 'none'`,
		},
	}),
});
