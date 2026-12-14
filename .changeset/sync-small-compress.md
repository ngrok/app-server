---
"@ngrok/app-server": patch
---

When the process has one CPU, `streamingCompress()` on the node host compresses a small page in one synchronous zlib call: a body that ends with its first chunk, up to 12 KiB for gzip and 8 KiB for brotli. For brotli, that also covers a body of more chunks that ends while the stream holds its start. Before, each such body went to a thread of the libuv pool, which has no CPU of its own there, and its output came back in a later turn of the event loop. With 64 open connections on one CPU, a rendered page of 6 KB has a median response time of 63 ms to 68 ms, against 70 ms to 73 ms. The bytes of the response do not change.

The host reads the CPU count at its start from `os.availableParallelism()`. On Node.js 26.15, Bun 1.4.5, and Deno 2.9.9, that count follows the CPU set of the process and the CPU limit of its container, and a limit under 2 CPUs counts as one. Bun 1.3.0 gives the CPUs of the machine, so the host there compresses as before. A process with 2 or more CPUs compresses as before, because the synchronous call cost a busy server with 2 CPUs 11% to 13% of its pages each second.

What changes for an app on one CPU: the call blocks the event loop for up to about 0.1 ms for each such page. A longer body, and a body that waits for its next chunk, compress as before.
