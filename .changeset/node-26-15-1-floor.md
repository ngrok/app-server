---
"@ngrok/app-server": minor
---

Require Node 26.15.1 or later. Node 26.15.1 fixes CVE-2026-143945, a critical vulnerability in `JSON.parse()`. An app on an earlier Node 26 release must move to 26.15.1 or later.

Before: `"engines": { "node": "^26.15.0" }`. After: `"engines": { "node": "^26.15.1" }`.
