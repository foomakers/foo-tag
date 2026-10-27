# Subdomain Catalog Index

This folder contains the strategic subdomain definitions for the LearnnTag product. Each file provides a detailed specification for a business subdomain, supporting Domain-Driven Design and team organization.

## Subdomain List

### Core Subdomains

- [Channel Collaboration](./channel-collaboration.md) — Volatility: High
- [Safe Agent Execution](./safe-agent-execution.md) — Volatility: High
- [Agent Session](./agent-session.md) — Volatility: High

### Supporting Subdomains

- [Repository Workspace](./repository-workspace.md) — Volatility: Medium
- [External Operations Integrity](./external-operations-integrity.md) — Volatility: Medium
- [Budget Control](./budget-control.md) — Volatility: Medium
- [Operations Admin](./operations-admin.md) — Volatility: Medium

### Generic Subdomains

- [Slack Messaging](./slack-messaging.md) — Volatility: Low
- [Tool Connectivity](./tool-connectivity.md) — Volatility: Low

## Subdomain Relationship Matrix

| From | To | Relationship Type | Data/Knowledge Flow | Coordination Level |
| ---- | -- | ----------------- | ------------------- | ------------------ |
| Agent Session | Safe Agent Execution | Customer/Supplier | run requests down, results up | High |
| Agent Session | Repository Workspace | Customer/Supplier | job workspace, repository skills | High |
| Channel Collaboration | Slack Messaging | Conformist | events in, messages out | Medium |
| Channel Collaboration | Agent Session | Customer/Supplier | ordered inputs and commands down, results and questions up | High |
| Agent Session | Budget Control | Customer/Supplier | budget checks, blocks | Medium |
| Safe Agent Execution | Tool Connectivity | Conformist | allowed operations | Medium |
| Safe Agent Execution | External Operations Integrity | Partnership | operations rows before writes | High |
| Repository Workspace | Tool Connectivity | Conformist | GitHub App clone | Low |
| External Operations Integrity | Tool Connectivity | Conformist | idempotency, reconciliation | Medium |
| Operations Admin | Agent Session | Customer/Supplier | status, unblock | Low |

---

For details on each subdomain, see the linked files above. This catalog is the foundation for bounded context definition and team alignment.
