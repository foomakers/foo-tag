# Runbook: onboard a repo (`learnn-com/learnn`)

Reusable for other repos (e.g. `learnn-com/website`, #48): replace the channel ID, repo and
Linear team. Binding is pure config (PRD rule 10); nothing hard-codes a name.

> **Verifica live rinviata**: i passi marcati **PENDING** non sono eseguiti in questa consegna.
> Il maintainer li verifica in pre-release.

## 1. Binding (config)

Per-channel binding, isolated from other channels (#40). Set in the service `.env`
(git-ignored; see [runbook-deploy.md](runbook-deploy.md) § Host preparation):

```dotenv
LEARNN_TAG_CHANNEL_ID=<id of #learnn-channel>
LEARNN_TAG_REPO=learnn-com/learnn
LEARNN_TAG_ADMINS=<admin Slack member IDs>
LEARNN_TAG_ALLOWLIST=<user Slack member IDs>   # optional
COMMAND_ALLOWLIST=<IDs allowed run/stop/resume>
```

- Tracker: Linear (#43). Results land on the Linear issue with the Slack thread link (#44, #45).
- Empty allowlist denies everyone except admins. Re-running the seed is idempotent: the first
  nonempty seed initializes the channel once; later changes go through `agent allowlist|admin`
  (README § Channel access).

## 2. GitHub App (least privilege)

Install on **`learnn-com/learnn` only** (not org-wide). Permissions checklist:

- [ ] Repository contents: **Read-only**
- [ ] Issues: **Read-only**
- [ ] No other permission (no write, no admin, no org scope)
- [ ] Repository access: selected repo `learnn-com/learnn` only
- [ ] Credentials stay in `.env`; never in the sandbox (credential proxy, #55)

`agent init` connector check fails closed if the App is missing or over-privileged.

## 3. Verify

```bash
agent init     # checks: Slack, binding, connectors, storage, sandbox config → exit 0
agent doctor   # re-checks; expect all surfaces OK
```

Expected: five surfaces reported OK, exit code 0. Any failure → non-zero exit with the failing
surface named; fix and re-run (idempotent).

## 4. Verifica live (pre-release)

| # | Step | Expected | Status |
| - | ---- | -------- | ------ |
| 1 | Install GitHub App on `learnn-com/learnn` per § 2 | Read-only contents+issues, bound repo only | **PENDING** |
| 2 | Seed binding, admins and allowlist in production DB/service | Channel bound, isolated from others | **PENDING** |
| 3 | `agent init` then `agent doctor` against live Slack/Linear | Exit 0, five surfaces OK | **PENDING** |
| 4 | Smoke refinement in `#learnn-channel` | Result on Linear issue with thread link | **PENDING** |
| 5 | Mention from a non-allowlisted user | Refused, no job created | **PENDING** |
| 6 | Re-run seed/`agent init` | No duplicate state (idempotent) | **PENDING** |
