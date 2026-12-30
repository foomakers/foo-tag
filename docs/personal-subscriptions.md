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
