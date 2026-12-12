---
"@ngrok/app-server": patch
---

Skip the header snapshot when no header hook runs. On Node.js, the listener reads the final headers once in this case. With hooks, the listener still picks up changes from a wrapper of `fetch`.
