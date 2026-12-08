---
"@ngrok/app-server": patch
---

Remove the `@vercel/nft` dependency. The build now finds the files of an external package that the server loads with its own trace. The trace uses the parser that Vite already ships. So an install of `@ngrok/app-server` no longer gets `@vercel/nft` and the packages that it depends on, such as `tar`, `node-fetch`, and `glob`. For `@vercel/og` 1.0.1, the trace takes 0.44 s, not 1.4 s, and the copy has the same 130 files.

The trace follows each `import`, `export … from`, `import()`, and `require()` of a string, with the export conditions of Node, Bun, and Deno, each Deno `npm:` specifier, each `new URL("./…", import.meta.url)`, and each literal path that a module joins to `process.cwd()`. A package keeps each file when the trace cannot follow it: a module that does not parse, loads a path that it computes, passes on a `require` function or `import.meta.url` in a way that the trace does not follow, or reads `__dirname`, `__filename`, or `module.path` in CommonJS. When a module of the server build loads a path that it computes, such as `import(name)`, or a module gives a second argument to `require.resolve()`, each copied package keeps each file. An `import` of a package no longer copies the `require` entry of that package, because Node does not load it.
