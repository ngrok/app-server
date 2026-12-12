---
"@ngrok/app-server": patch
---

Use one fewer promise per plugin stage. The server still waits for each plugin and handles errors at the stage that threw.
