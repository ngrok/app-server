---
"@ngrok/app-server": patch
---

The build writes the compile cache of Node.js for the server build, into `.compile-cache` next to the server entry, and the entry reads it. A start of the server then compiles no module that is in the cache. For the React Router fixture, the server listens about 20 ms sooner, in about 97 ms and not about 117 ms, and the cache adds 433 KB to a server build of 1.8 MB.

What changes in the build: a new Node.js process compiles each `.js` and `.mjs` file of the server build, outside `node_modules`. It runs none of them, so no code of the app runs in the build. When the process writes no cache, the build warns and goes on. `appServer({ compileCache: false })` skips the step.

The vercel host writes no cache by default, because the cache adds about 44% to the compressed size of a function and no deploy showed yet that a function reads it. `appServer({ compileCache: true })` turns it on there.

The cache is for the Node.js version, the CPU architecture, and the V8 flags of the build. A server with another one, a cache from another build, a build with no cache, Bun, and Deno compile each module as before, with no error.
