---
"@ngrok/app-server": patch
---

`streamingCompress()` on the node host compresses a small page in one synchronous zlib call: a body that ends with its first chunk, up to 12 KiB for gzip and 8 KiB for brotli. For brotli, that also covers a body of more chunks that ends while the stream holds its start. Before, each such body went to a thread of the libuv pool, and its output came back in a later turn of the event loop, after each render that was ready. With 50 open connections, the median response time of a React Router page of 7 KB goes from about 91 ms to about 61 ms with gzip, and from about 96 ms to about 62 ms with brotli. The page waits 50 ms for its data. The bytes of the response do not change.

What changes for an app: the call blocks the event loop for up to about 0.1 ms for each such page, and that time moves from a pool thread to the main thread. So a server at full load with spare CPU cores sends about 10% fewer brotli pages each second. A longer body, and a body that waits for its next chunk, compress as before.
