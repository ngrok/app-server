---
"@ngrok/app-server": patch
---

On a host with one CPU, `streamingCompress` now gives the synchronous brotli call an output buffer of 4,032 bytes from the buffer pool of Node.js. Before, Node.js allocated 16 KiB outside the V8 heap for each call, and V8 ran a full garbage collection more often. The brotli bytes of each response do not change.
