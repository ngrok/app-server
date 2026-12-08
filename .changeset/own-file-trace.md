---
"@ngrok/app-server": patch
---

Remove the `@vercel/nft` dependency. The build now finds the files of an external package that the server loads with its own trace. The trace uses the parser that Vite already ships. So an install of `@ngrok/app-server` no longer gets `@vercel/nft` and the packages that it depends on, such as `tar`, `node-fetch`, and `glob`. For `@vercel/og` 1.0.1, the trace takes 0.27 s, not 1.4 s, and the copy has the same 130 files.

The trace follows each `import`, `export … from`, `import()`, and `require()` of a string, with the export conditions of Node, Bun, and Deno, and each `new URL("./…", import.meta.url)`. A package keeps each file when the trace cannot follow it: a module that does not parse, loads a path that it computes, or reads `__dirname` or `__filename` in CommonJS. An `import` of a package no longer copies the `require` entry of that package, because Node does not load it.
