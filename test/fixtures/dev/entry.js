// A server build entry for the `app-server start` check in `test/runtimes.ts`.
import { join } from "node:path";
import { createEntry, createServer, shutdownSignal } from "../../../dist/index.js";
import { host } from "../../../dist/node.js";
import { siblingLoads } from "./sibling.js";

function report(message, attributes) {
	process.stdout.write(`${JSON.stringify({ message, ...attributes })}\n`);
}

// Why: with `ENTRY_FAILS_ONCE`, the first load fails, as a load does whose local service still starts.
// Why the wait: the check sends a request that joins the load before it fails.
globalThis.entryLoads = (globalThis.entryLoads ?? 0) + 1;
if (process.env.ENTRY_FAILS_ONCE === "1" && globalThis.entryLoads === 1) {
	await new Promise((resolve) => setTimeout(resolve, 500));
	report("entry failed");
	throw new Error("The first load of the entry fails.");
}

// Why: the check sees that a stop signal aborts the signal that module-level code reads.
shutdownSignal().addEventListener("abort", () => report("entry saw shutdown"), { once: true });

export const appServer = createEntry({
	app: createServer(),
	host,
	framework: () => ({
		name: "stub",
		clientDirectory: join(import.meta.dirname, "../client"),
		fetch: async () => {
			// Why: React Router's `entry.server` leaves a render abort timer like this one.
			setTimeout(() => {}, 60_000);
			return new Response("rendered", { headers: { "Content-Type": "text/html" } });
		},
	}),
});

// Why last: the check sees when `start` loaded this module in full.
report("entry loaded", { siblingLoads });
