# Go front process (prototype, not for merge)

A native front process for app-server, built to answer one question: does a Go process in front of Node make ngrok's apps faster? It owns the public port. It serves the client build from memory, with the build's brotli and gzip copies. It pipes every other request to the Node server and compresses text with gzip (klauspost) or brotli (andybalholm), and it flushes after each upstream chunk. This is the shape of Next.js 16.5's `next start --experimental-new-server` for requests that Node renders.

Answer: no, for a rendered page. It is faster only for static files, and Node already serves those at 13,000 requests per second for each process.

## Results

Fixture: the ebi app fixture behind `createServer({ plugins: defaultPlugins({ contentSecurityPolicy }) })`, `GET /endpoints`, a 6.7 KB PPR page whose API waits 50 ms. Node.js 26.14, Go 1.25.5, one Node process, an 8-vCPU Linux orb, `oha` 1.17 on the same machine, 10 s runs after a 2 s warm-up. CPU is utime and stime from `/proc` of each process and its threads, divided by the count of 200 responses. RSS is the sum over the processes.

| Setup | Path | Conc. | req/s | p99 | CPU/req (Node + Go) | Peak RSS |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| Node, `defaultPlugins()` | `/endpoints`, br | 200 | 1,351–1,373 | 194–211 ms | 1.36–1.42 ms | 389–402 MB |
| Node without `streaming-compress` | `/endpoints` | 200 | 1,574–1,620 | 170–188 ms | 0.84–0.86 ms | 332–336 MB |
| Go front, br, + Node | `/endpoints`, br | 200 | 1,480 | 200 ms | 1.64 ms (0.92 + 0.73) | 705 MB |
| Go front, gzip, + Node | `/endpoints`, gzip | 200 | 1,567 | 219 ms | 1.30 ms (0.86 + 0.44) | 646 MB |
| Go front, no compression, + Node | `/endpoints` | 200 | 1,606 | 179 ms | 1.16 ms (0.84 + 0.31) | 386 MB |
| Node, `defaultPlugins()` | 15 KB JS asset, br copy | 200 | 12,637 | 22.7 ms | 0.080 ms | 176 MB |
| Go front | 15 KB JS asset, br copy | 200 | 144,681 | 6.2 ms | 0.034 ms | 92 MB |

Cold start, spawn to the first 200: Node 162–184 ms to the first rendered page (73 MB RSS); Go 7–16 ms to the first static file (9 MB RSS). A rendered page still waits for Node.

## Why it loses for a rendered page

- The proxy hop costs 0.31 ms of Go CPU for each request, and Node still parses the same request. Next.js says the same: requests that Node serves "pass through an extra proxy hop".
- Pure-Go brotli costs more CPU than Node's C brotli.
- The request rate goes up only because Go uses the other cores. For each core, it is worse.

## Run it

```sh
go build -o front . && ./front -listen :4200 -upstream 127.0.0.1:4100 -client <app>/build/client
```
