# External Operations Integrity (Supporting Subdomain)

> Classification: **Supporting**
> Volatility: **Medium** — defaulted from classification (Core→High, Supporting→Medium, Generic→Low), human override: none

**Business Purpose:**
Guarantee that no external write is lost, hidden or silently duplicated, and that the service can be restored.

**Key Capabilities:**

- `operations` rows written before any external call; `uncertain` state and reconciliation
- Block automatic replay after a crash when writes already happened; admin unblock
- Result save with verified manifest
- Database replication and restore on an empty host

**Strategic Importance:**
Necessary for the integrity promise; standard techniques.

**Complexity Assessment:**
Medium — per-connector reconciliation and crash-boundary tests.

**Data Ownership:**
operations, manifests, replication state.

**Dependencies:**

- Depends on: Tool Connectivity (idempotency identities)
- Provides to: Safe Agent Execution, Collaborative Session

**Team Recommendations:**
Backend engineer; failure tests written with the protected component.

**Implementation Priority:**
High — never removed; restore is a gate B criterion.
