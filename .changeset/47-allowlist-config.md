---
'@learnn/admin-cli': minor
'@learnn/collaboration': minor
'@learnn/connectors': minor
'@learnn/execution': minor
'@learnn/integrity': minor
'@learnn/service': minor
'@learnn/session': minor
'@learnn/shared': minor
---

Mentions are authorized per Slack user: the bound channel denies everyone by default, including Q&A and `status`, until `LEARNN_TAG_ALLOWLIST` or `LEARNN_TAG_ADMINS` seeds the allowlist. The seed applies once per channel. The service also reads `ANTHROPIC_AGENT_ID`, `ANTHROPIC_ENVIRONMENT_ID`, `ANTHROPIC_GITHUB_READ_TOKEN` and `GITHUB_ISSUES_WRITE_TOKEN`. Without the read token, sessions mount public repositories only. Without the write token, refinements are not written to GitHub. Both tokens must differ from every service secret. See `docs/runbook-deploy.md` § Pilot configuration.
