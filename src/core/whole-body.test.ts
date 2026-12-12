import { describe, expect, it } from "vitest";
import { wholeBody, wholeBytes } from "./whole-body.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

describe("wholeBody", () => {
	it("gives its own bytes, not a copy, to a writer that takes them before a read", () => {
		const kept = encoder.encode("0123456789");
		const body = wholeBody(kept);

		expect(wholeBytes(body)).toBe(kept);
		expect(body.locked).toBe(false);
	});

	it("keeps its bytes in a response, and in a response that a stage makes from that response", () => {
		const kept = encoder.encode("0123456789");
		const response = new Response(wholeBody(kept), { headers: { "Content-Type": "text/plain" } });
		const copy = new Response(response.body, response);

		expect(copy.body == null ? undefined : wholeBytes(copy.body)).toBe(kept);
	});

	it("gives a reader a copy, so a reader that changes or moves its chunk leaves the kept bytes whole", async () => {
		const kept = encoder.encode("0123456789");

		const changed = await wholeBody(kept).getReader().read();
		changed.value?.fill(0);
		const moved = await wholeBody(kept).getReader().read();
		// Why a transfer: it detaches the buffer of the chunk, as a write to a byte stream does.
		if (moved.value != null) {
			structuredClone(moved.value.buffer, { transfer: [moved.value.buffer] });
		}

		expect(decoder.decode(kept)).toBe("0123456789");
		await expect(new Response(wholeBody(kept)).text()).resolves.toBe("0123456789");
	});

	it("gives a reader the bytes of a view only", async () => {
		const kept = encoder.encode("0123456789");

		await expect(new Response(wholeBody(kept.subarray(2, 5))).text()).resolves.toBe("234");
	});

	it("ends at the first read when it has no bytes", async () => {
		const body = wholeBody(new Uint8Array());

		await expect(body.getReader().read()).resolves.toStrictEqual({ done: true, value: undefined });
	});

	it("has no bytes for a writer once a reader holds it, so the bytes go out once", async () => {
		const kept = encoder.encode("0123456789");
		const locked = wholeBody(kept);
		const reader = locked.getReader();
		const whileLocked = wholeBytes(locked);
		await reader.read();
		reader.releaseLock();

		expect(whileLocked).toBeUndefined();
		expect(wholeBytes(locked)).toBeUndefined();
	});

	it("has no bytes for a writer after a cancel", async () => {
		const body = wholeBody(encoder.encode("0123456789"));
		await body.cancel();

		expect(wholeBytes(body)).toBeUndefined();
	});

	it("has no bytes for a writer when a stage changes it, and the stage reads each byte", async () => {
		const kept = encoder.encode("abc");
		const upper = new TransformStream<Uint8Array, Uint8Array>({
			transform(chunk, controller) {
				controller.enqueue(encoder.encode(decoder.decode(chunk).toUpperCase()));
			},
		});
		const changed = wholeBody(kept).pipeThrough(upper);

		expect(wholeBytes(changed)).toBeUndefined();
		await expect(new Response(changed).text()).resolves.toBe("ABC");
		expect(decoder.decode(kept)).toBe("abc");
	});

	it("has no bytes for a writer in each half of a clone", () => {
		const response = new Response(wholeBody(encoder.encode("0123456789")));
		const clone = response.clone();

		expect(response.body == null ? "none" : wholeBytes(response.body)).toBeUndefined();
		expect(clone.body == null ? "none" : wholeBytes(clone.body)).toBeUndefined();
	});
});
