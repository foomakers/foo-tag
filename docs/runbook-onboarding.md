# Runbook: onboard a repo (`learnn-com/learnn`)

Reusable for other repos (e.g. `learnn-com/website`, #48): append one binding (channel ID, repo)
and set the Linear team key. Binding is pure config (PRD rule 10); nothing hard-codes a name.

> **Verifica live rinviata**: i passi marcati **PENDING** non sono eseguiti in questa consegna.
> Il maintainer li verifica in pre-release.

## 1. Binding (config)

Per-channel binding, isolated from other channels (#40). Set in the service `.env`
(git-ignored; see [runbook-deploy.md](runbook-deploy.md) § Host preparation). **Append** to the
existing `LEARNN_TAG_CHANNELS` JSON array, keeping current bindings; do not use the legacy
`LEARNN_TAG_CHANNEL_ID`/`LEARNN_TAG_REPO` (at most one binding; ignored when `LEARNN_TAG_CHANNELS` is set):

```dotenv
LEARNN_TAG_CHANNELS=[...existing, {"channelId":"<id of #learnn-channel>","repo":"learnn-com/learnn","tracker":"linear","admins":["<admin Slack member IDs>"],"allowlist":["<user Slack member IDs>"]}]
LINEAR_API_TOKEN=<Linear API token>
LINEAR_TEAM_KEY=<Linear team key>
GITHUB_TOKEN=<token with read access to learnn-com/learnn>
COMMAND_ALLOWLIST=<IDs allowed run/stop/resume>
```

- `allowlist` optional. `tracker: "linear"` can be replaced by `LEARNN_TAG_TRACKER=linear` (global)
  or the repo adoption declaration (#43); the declaration wins and a conflict fails startup.
- `LINEAR_API_TOKEN` and `LINEAR_TEAM_KEY` are required once any binding uses Linear; config fails otherwise.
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

Least privilege is enforced by this checklist, not by code. `agent init`/`doctor` connector check
only verifies that `GITHUB_TOKEN` reads `GET /repos/learnn-com/learnn` (HTTP 200); it does not detect
over-privilege.

## 3. Verify

```bash
agent init     # config, slack, binding, connectors, storage, sandbox → exit 0
agent doctor   # config, database, migrations, slack, connectors, storage → exit 0
```

Expected: `init` reports 6 rows OK, `doctor` 6 rows OK, exit code 0. Any failure → non-zero exit with the failing
surface named; fix and re-run (idempotent).

## 4. Verifica live (pre-release)

| #   | Step                                                        | Expected                                   | Status      |
| --- | ----------------------------------------------------------- | ------------------------------------------ | ----------- |
| 1   | Install GitHub App on `learnn-com/learnn` per § 2           | Read-only contents+issues, bound repo only | **PENDING** |
| 2   | Seed binding, admins and allowlist in production DB/service | Channel bound, isolated from others        | **PENDING** |
| 3   | `agent init` then `agent doctor` against live Slack/Linear  | Exit 0, all rows OK                        | **PENDING** |
| 4   | Smoke refinement in `#learnn-channel`                       | Result on Linear issue with thread link    | **PENDING** |
| 5   | Mention from a non-allowlisted user                         | Refused, no job created                    | **PENDING** |
| 6   | Re-run seed/`agent init`                                    | No duplicate state (idempotent)            | **PENDING** |
