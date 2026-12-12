---
"@ngrok/app-server": patch
---

The build writes the compile cache of Node.js for the server build, into `.compile-cache` next to the server entry, and the entry reads it. A start of the server then compiles no module that is in the cache. For the React Router fixture, the server listens about 20 ms sooner, in about 105 ms and not about 125 ms, and the cache adds 396 KB to a server build of 1.8 MB.

What changes in the build: it loads the server entry once in a new Node.js process, so the module-level code of the app runs at build time. No server starts. An entry that throws there, or that does not load in 20 s, gets a warning, and the build goes on. `appServer({ compileCache: false })` skips the step.

The cache is for the Node.js version and the CPU architecture of the build. A server on another version or architecture, a cache from another build, a build with no cache, Bun, and Deno compile each module as before, with no error.
