# Runbook: onboard a repo (`learnn-com/learnn`)

Reusable for other repos (e.g. `learnn-com/website`, #48): append one binding (channel ID, repo)
and set the Linear team key. Binding is pure config (PRD rule 10); nothing hard-codes a name.

> **Verifica live rinviata**: i passi marcati **PENDING** non sono eseguiti in questa consegna.
> Il maintainer li verifica in pre-release.

## 1. Binding (config)

Per-channel binding, isolated from other channels (#40). Set in the service `.env`
(git-ignored; see [runbook-deploy.md](runbook-deploy.md) § Host preparation). **Append** to the
existing `FOO_TAG_CHANNELS` JSON array, keeping current bindings; do not use the legacy
`FOO_TAG_CHANNEL_ID`/`FOO_TAG_REPO` (at most one binding; ignored when `FOO_TAG_CHANNELS` is set):

```dotenv
FOO_TAG_CHANNELS=[...existing, {"channelId":"<id of #learnn-channel>","repo":"learnn-com/learnn","tracker":"linear","admins":["<admin Slack member IDs>"],"allowlist":["<user Slack member IDs>"]}]
LINEAR_API_TOKEN=<Linear API token>
LINEAR_TEAM_KEY=<Linear team key>
GITHUB_TOKEN=<token with read access to learnn-com/learnn>
COMMAND_ALLOWLIST=<IDs allowed run/stop/resume>
```

- `allowlist` optional. Binding `tracker` / `FOO_TAG_TRACKER` only scope connector reads and config validation
  (`LINEAR_API_TOKEN`, `LINEAR_TEAM_KEY` required once any binding uses Linear; config fails otherwise).
  `LINEAR_TEAM_KEY` filters backlog reads only.
- **Refinement write (AC4) is routed by the target repo's adoption, not by binding/env.** `trackerRouting`
  (`apps/service/src/tracker-route.ts`) order: declaration in `learnn-com/learnn` → channel's remembered answer →
  question in thread. Team key comes from the declaration (`declaredLinearTeam`), not `LINEAR_TEAM_KEY`.
- Tracker: Linear (#43). Results land on the Linear issue with the Slack thread link (#44, #45).
- Empty allowlist denies everyone except admins. Re-running the seed is idempotent: the first
  nonempty seed initializes the channel once; later changes go through `agent allowlist|admin`
  (README § Channel access).

### Chat-only channel

Add a channel entry without `repo` and keep existing entries in the array.

```json
[
  {"channelId":"<chat channel id>","admins":["<admin member id>"],"allowlist":["<member id>"]}
]
```

Use the same admins and allowlist. Mention the bot from an allowed account and ask how to start a team workshop. The reply stays in the thread and uses no sandbox. Follow up with “What is on the backlog?” The bot asks which repository to use. An admin can configure a repository the channel is authorized to use. Repeat the question once it is configured and the repository’s tracker rules apply. Until then, general chat continues and repository work and skills wait. Remove the entry to disable the channel.

![Local output from agent init and agent doctor listing C_CHAT_ONLY as “(no repository)” with simulated connectivity checks](../apps/website/public/images/chat-only/onboarding.png)

### Required in `learnn-com/learnn` (adoption)

`.pair/adoption/tech/way-of-working.md`, under `## Project Management`, a line:

```md
- Linear is adopted for project management, team `KEY`
```

Without it, smoke step 4 asks the tracker in thread instead of writing to Linear. Startup conflict check
(binding vs declaration) reads the service cwd declaration, not `learnn-com/learnn`.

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
agent doctor   # config, database, migrations, binding, slack, connectors, storage → exit 0
```

Both commands exit 0 when their checks pass and show `channel -> (no repository)` for a chat-only entry. A failure names the failing surface and returns a non-zero exit code.

## 4. Verifica live (pre-release)

| #   | Step                                                        | Expected                                   | Status      |
| --- | ----------------------------------------------------------- | ------------------------------------------ | ----------- |
| 0   | Declaration above present in `learnn-com/learnn` default branch | Refinement routes to Linear, no thread question | **PENDING** |
| 1   | Install GitHub App on `learnn-com/learnn` per § 2           | Read-only contents+issues, bound repo only | **PENDING** |
| 2   | Seed binding, admins and allowlist in production DB/service | Channel bound, isolated from others        | **PENDING** |
| 3   | `agent init` then `agent doctor` against live Slack/Linear  | Exit 0, all rows OK                        | **PENDING** |
| 4   | Smoke refinement in `#learnn-channel` (no tracker question) | Result on Linear issue with thread link    | **PENDING** |
| 5   | Mention from a non-allowlisted user                         | Refused, no job created                    | **PENDING** |
| 6   | Re-run seed/`agent init`                                    | No duplicate state (idempotent)            | **PENDING** |

## 5. Second repo: `learnn-com/website` (#48)

Same procedure as above, nothing repo-specific in code. Differences:

- Binding (append to `FOO_TAG_CHANNELS`, keep existing ones):

  ```json
  {"channelId":"<id of #website-channel>","repo":"learnn-com/website","tracker":"linear","admins":["<admin Slack member IDs>"],"allowlist":["<pilot user Slack member IDs>"]}
  ```

- `GITHUB_TOKEN` must read both `learnn-com/learnn` and `learnn-com/website` (App installed on those repos only).
- Tracker declaration (§ 1 "Required in `learnn-com/learnn` (adoption)") goes in **`learnn-com/website`**
  `.pair/adoption/tech/way-of-working.md`. Undeclared → the bot asks in thread, never guesses.
- Least-privilege checklist (§ 2) applies with repo `learnn-com/website`; GitHub App selected repos = both bound repos, nothing else.
- Isolation: `#website-channel` resolves only to `learnn-com/website`; `#learnn-channel` is unaffected.
  Covered by `packages/collaboration/src/__tests__/binding.test.ts` (N bindings) and `packages/shared/src/__tests__/config.test.ts`.
- Idempotent seed / empty-allowlist-denies-all: `packages/collaboration/src/allowlist.test.ts`. Runtime edits via `agent allowlist|admin`.

### Verifica live (pre-release) — `learnn-com/website`

| #   | Step                                                              | Expected                                        | Status      |
| --- | ----------------------------------------------------------------- | ----------------------------------------------- | ----------- |
| 1   | Install GitHub App on `learnn-com/website` per § 2                | Read-only contents+issues, bound repos only     | **PENDING** |
| 2   | Declare tracker in `learnn-com/website` adoption                  | Refinement routes to tracker, no thread question | **PENDING** |
| 3   | Seed `#website-channel` binding, admins, allowlist                | Channel bound, isolated from `#learnn-channel`  | **PENDING** |
| 4   | `agent init` then `agent doctor` against live services            | Exit 0, all rows OK                             | **PENDING** |
| 5   | Smoke refinement in `#website-channel` by allowlisted user        | Issue on tracker with thread link               | **PENDING** |
| 6   | Mention from non-allowlisted user                                 | Refused, no job created                         | **PENDING** |
| 7   | Fold any gap found while following this runbook back into it      | Runbook updated, still reusable                 | **PENDING** |
