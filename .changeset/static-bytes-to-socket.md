---
"@ngrok/app-server": patch
---

On Node.js, a static file that the server keeps in memory goes to the socket from that memory. Before, each request copied the bytes of the file, put the copy in a stream, and the listener read the stream back. Now the listener writes the kept bytes, with no copy and no read. A stage that reads or changes the body still gets its own copy, and so does each other runtime.

On the React Router fixture, one request for a 68 KB brotli asset takes 183 µs, down from 212 µs, and one for a 233 KB asset with no encoding takes 288 µs, down from 312 µs. A prerendered page of 1.3 KB runs 2.2% fewer instructions.
