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

The contract checks the current channel allowlist and two-way verified identity link before binding a simulated sign-in to one member, provider and run. Start a fresh sign-in for each new run. An expired sign-in, changed link, lookup outage or disconnect requires fresh sign-in. Disconnect removes the pending in-memory record and invalidates an overlapping admission. Status results are generic on refusal. Synthetic provider account IDs exist only inside the fixture.

The tests make no provider calls and consume no provider allowance. Both personal routes remain unavailable, including when the provider or its limit is unavailable. There is no personal session database, billing state or setting to migrate. To roll back the offline delivery, revert its test and documentation changes. Use the existing environment settings for any separate, deliberate move to an approved org API model.
