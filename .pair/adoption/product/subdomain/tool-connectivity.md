# Tool Connectivity (Generic Subdomain)

> Classification: **Generic**
> Volatility: **Low** — defaulted from classification (Core→High, Supporting→Medium, Generic→Low), human override: none

**Business Purpose:**
Reach company tools through one connector model, so a new tool is a new connector, not an agent change.

**Key Capabilities:**

- Connector configuration and explicit read/write operation lists
- Linear and GitHub (App: clone, issues, comments); then Notion, PostHog, Stripe
- Per-connector reconciliation rules
- Connectors also serve the coordinator outside the sandbox, read-only, with keys kept in the service
- The repository's PM tool (GitHub Issues/Projects or Linear) is a read/write connector

**Strategic Importance:**
Commodity integrations with third-party APIs.

**Complexity Assessment:**
Medium — GraphQL query/mutation split, POST-for-read APIs, idempotency differences.

**Data Ownership:**
Connector registry and operation lists (keys stay in the service environment).

**Dependencies:**

- Depends on: none
- Provides to: Safe Agent Execution, Repository Workspace, External Operations Integrity

**Team Recommendations:**
Backend engineer; sacrifice order Stripe, PostHog, Notion.

**Implementation Priority:**
High for Linear and GitHub, Low for the rest.

**Implementation Volatility** (Generic subdomains only):
Medium — tools and their APIs change; more connectors are planned (vision).
