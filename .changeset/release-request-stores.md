---
"@ngrok/app-server": patch
---

Release a custom host's request store when the host and its last request go away. Work that outlives a response still reads its request through `requestContext()`, even from another copy of the package.
