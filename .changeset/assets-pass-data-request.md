---
"@ngrok/app-server": patch
---

`assets()` now passes a data request of the framework to the next stage when no file has its path. Before, each missing path under the assets directory got the plain 404. So a framework whose data URL is the page's path with a suffix segment, such as ebi's `/assets/_ebi` for a page at `/assets`, got the 404 for that page's data, and the page loaded as a document on each navigation. A missing asset still gets the plain 404 with `Cache-Control: no-store`.
