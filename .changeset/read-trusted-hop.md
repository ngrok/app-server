---
"@ngrok/app-server": patch
---

Read `X-Forwarded-For` from the right and stop at `trustedProxyHops`. Empty entries still do not count. If the header has fewer addresses than trusted hops, the server still uses the leftmost address.
