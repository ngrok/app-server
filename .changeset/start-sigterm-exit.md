---
"@ngrok/app-server": patch
---

`app-server start` of a React Router app now exits with 0 on `SIGTERM`, after its whole shutdown. Before, it exited with 143 and could skip the end of the shutdown, such as the `onShutdown` of the app. React Router's typegen makes a Vite dev server of its own, and Vite gives that server a `SIGTERM` listener that exits the process when that server closes. `start` now makes each `process.exit()` during its shutdown wait for the end of the shutdown. Fixes #136.
