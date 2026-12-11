---
"@ngrok/app-server": patch
---

`assets()` now passes a data request of the framework to the next stage when no file has its path and the path has no file extension. Before, each missing path under the assets directory got the plain 404. So a framework whose data URL is the page's path with a suffix segment, such as ebi's `/assets/_ebi` for a page at `/assets`, got the 404 for that page's data, and the page loaded as a document on each navigation. A missing path with a file extension still gets the plain 404 with `Cache-Control: no-store`, also when the framework takes it as a data request, as React Router takes each `.data` path.
