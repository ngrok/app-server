---
"@ngrok/app-server": patch
---

In development, a rendered page that an Amp portal requests gets the portal's review widget script with the page's CSP nonce. Before, the policy blocked the copy of the widget that the portal adds, so the review button did not show. Production and other development requests do not change.
