/** The bytes of each body from {@link wholeBody} that no one read yet. */
const unread = new WeakMap<ReadableStream<Uint8Array>, Uint8Array>();

/**
 * A body of `bytes` that the caller keeps and never changes, such as a file
 * that stays in memory.
 *
 * - A listener that writes each response itself takes the bytes with
 *   {@link wholeBytes}, so they go to its socket with no copy and no read.
 * - Each other reader gets one chunk with a copy of the bytes. Why a copy: a
 *   later stage can change the bytes that it reads.
 *
 * Why no bytes until the first read: a body that the listener takes, or that
 * no one reads, then costs no copy.
 *
 * @example
 * const response = new Response(wholeBody(kept));
 */
export function wholeBody(bytes: Uint8Array): ReadableStream<Uint8Array> {
	const body = new ReadableStream<Uint8Array>(
		{
			pull(controller) {
				unread.delete(body);
				if (bytes.byteLength > 0) {
					// Why a new array: it copies the bytes of a view only, not all of its buffer.
					controller.enqueue(new Uint8Array(bytes));
				}
				controller.close();
			},
			cancel() {
				unread.delete(body);
			},
		},
		// Why 0: the stream then calls `pull` at the first read, not when it is made.
		{ highWaterMark: 0 },
	);
	unread.set(body, bytes);
	return body;
}

/**
 * The bytes of a body from {@link wholeBody} that no one read and no one
 * reads now, or `undefined`. The bytes are not a copy: write them, and do
 * not change them. A body that a stage put in a new response keeps its
 * bytes, and a body that a stage read, changed, or cancelled has none.
 *
 * @example
 * const bytes = response.body == null ? undefined : wholeBytes(response.body);
 */
export function wholeBytes(body: ReadableStream<Uint8Array>): Uint8Array | undefined {
	// Why not for a locked body: its reader gets the bytes, so a second writer must not send them.
	return body.locked ? undefined : unread.get(body);
}
