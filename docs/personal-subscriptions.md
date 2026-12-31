# Personal subscriptions in Docker

[#217](https://github.com/foomakers/foo-tag/issues/217) covers an offline prototype. Claude Code and Codex personal subscriptions are unavailable in FooTag. The evidence below uses synthetic identities and material.

## Provider feasibility

| Provider | Documented capability | Evidence required for activation |
| --- | --- | --- |
| Claude Code | Anthropic documents conditions for hosting its unmodified CLI, including individual authentication and billing. Its Bash sandbox covers shell commands. Built-in file operations, hooks and local MCP servers require their own protection. | Review the hosted flow against Anthropic's terms. Show that the pinned CLI can use supported private sign-in and that every repository-controlled operation stays outside the login domain. |
| Codex | The CLI supports Sign in with ChatGPT and can keep credentials in a local file or credential store. Managed permission profiles can constrain filesystem access. | Confirm hosted subscription eligibility and supported credential handling. Verify the pinned Linux profile across built-in tools, subprocesses and credentials created after startup. |

- Claude Code references. [Legal and compliance](https://code.claude.com/docs/en/legal-and-compliance), [Bash sandboxing](https://code.claude.com/docs/en/sandboxing).
- Codex references. [Authentication](https://learn.chatgpt.com/docs/auth), [Permissions](https://learn.chatgpt.com/docs/permissions), [Non-interactive mode](https://learn.chatgpt.com/docs/non-interactive-mode).

The Docker runner gives the agent a workspace and scoped proxy sockets. A real personal login would need its own trusted domain and provider-approved egress. Same-user permission checks and a shell sandbox alone provide insufficient isolation for a CLI that also owns direct file tools. The synthetic Linux permissions result recorded on the card establishes file ownership behavior only. Hosted feasibility remains open for both providers.

## Offline operation and rollback

Use the workspace Node and pnpm versions and install the lockfile dependencies. Run the synthetic sign-in contract with `pnpm --filter @learnn/session test personal-subscription.test.ts`. To exercise Docker, [build the pinned pi image](docker-pi-contract.md#docker-pi-contract-for-26) and run the following on the Linux Docker host so the daemon and the test share the same Unix sockets and fixture paths.

```sh
PI_ISOLATION_INTEGRATION=1 PI_IMAGE=learnn-pi:1.4.0 \
  pnpm --filter @learnn/execution test isolation.integration.test.ts
```

The contract checks the current channel allowlist and two-way verified identity link before binding a simulated sign-in to one member, provider and run. Start a fresh sign-in for each new run. An expired sign-in, changed link, lookup outage or disconnect requires fresh sign-in. Disconnect removes the pending in-memory record, invalidates an overlapping admission and refuses sign-in evidence issued earlier for that scope. Status results are generic on refusal. Synthetic provider account IDs exist only inside the fixture.

The tests make no provider calls and consume no provider allowance. Both personal routes remain unavailable, including when the provider or its limit is unavailable. There is no personal session database, billing state or setting to migrate. To roll back the offline delivery, revert its test and documentation changes. Use the existing environment settings for any separate, deliberate move to an approved org API model.

## Offline evidence

| Check | Result |
| --- | --- |
| Synthetic session contract | Ten cases passed covering member and provider binding, single-use sign-in, expiry, link changes, disconnect races, replay after disconnect and generic outage refusal. The Session start contract opens two concurrent Docker jobs with distinct workspaces through an in-memory Docker runtime. Mismatched and revoked scopes open neither a job nor a model lease. |
| Linux Docker integration | Passed on Ubuntu 24.04 ARM64, Docker 29.5.2, Node 24.15.0 and pi 1.4.0. Both host-only synthetic login files were inaccessible, the workspace supported reads and writes, forbidden egress was denied and teardown removed the container and fixtures. |
| Existing execution guards | Twenty-seven tests passed across subscription policy, sandbox start planning and Claude Code model proxy refusal. |

The Docker test exercises the existing FooTag profile using a stand-in. Security review must still use the exact deployed isolation profile and pinned provider binaries, covering built-in file tools, shell, hooks, MCP, process and environment visibility, and late-created files with synthetic canaries. Provider login and real usage attribution remain pending.

## Slack live acceptance plan

**Claude Code and Codex: pending separate authorization.** For each provider, require a recorded decision on hosted terms, approved authentication and egress, a security review of the exact pinned deployment, and owner authorization for two eligible individual test accounts in an approved Slack test channel and repository. Set a trial usage limit before running. Start both accounts from clean sandboxes.

| Check from the Slack thread | Claude Code expected | Codex expected |
| --- | --- | --- |
| Private login | Claude account sign-in completes through the supported private Claude Code flow and binds to the verified member. | Sign in with ChatGPT completes through the supported private Codex flow and binds to the verified member. |
| Concurrent isolation | Two members can run simultaneously with separate Claude identities. Normal workspace tools work and repository tools cannot see either login or the other workspace. | Two members can run simultaneously with separate ChatGPT identities. Normal workspace tools work and repository tools cannot see either login or the other workspace. |
| Egress | Only the approved authentication and Claude service endpoints are available to the trusted provider domain. Repository tools have no direct provider egress. | Only the approved authentication and ChatGPT service endpoints are available to the trusted provider domain. Repository tools have no direct provider egress. |
| Renewal and fresh run | Beginning another sandbox or reaching expiry requires fresh supported sign-in under the no-persistence policy. | Beginning another sandbox or reaching expiry requires fresh supported sign-in under the no-persistence policy. |
| Disconnect and provider revocation | Disconnect or revoke the Claude login, race a new start and verify the next admission fails and local session material is removed. | Disconnect or revoke the ChatGPT login, race a new start and verify the next admission fails and local session material is removed. |
| Attribution and limits | Compare each run against the member's Claude usage. Refuse safely on a provider limit or outage, with zero FooTag paid fallback. | Compare each run against the member's ChatGPT usage. Refuse safely on a provider limit or outage, with zero FooTag paid fallback. |

Record provider, tested version and profile, case result, sanitized Slack status and usage attribution. Credential prompts belong only to the provider's private flow. Stop the trial on unexpected access, spend, attribution or cleanup and keep that provider disabled.
