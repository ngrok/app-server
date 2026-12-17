import { requestContext } from "@ngrok/app-server";

// A server component: it renders for each request, with the request ID of the server.
export function ServerComponent() {
	return <h1 data-request-id={requestContext()?.requestId}>RSC home</h1>;
}
