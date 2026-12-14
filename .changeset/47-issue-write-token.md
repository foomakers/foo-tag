---
'@learnn/connectors': minor
'@learnn/execution': minor
'@learnn/service': minor
---

The service reads `GITHUB_ISSUES_WRITE_TOKEN` to write refined issue bodies to GitHub. Without it, refinements are not written. The token must differ from every service secret. See `docs/runbook-deploy.md` § Pilot configuration.
