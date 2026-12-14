# Operations Admin (Supporting Subdomain)

> Classification: **Supporting**
> Volatility: **Medium** — defaulted from classification (Core→High, Supporting→Medium, Generic→Low), human override: none

**Business Purpose:**
Let an operator initialize, inspect, diagnose and recover the service.

**Key Capabilities:**

- `agent init / status / doctor / unblock / restore`
- Structured logs with redaction; passive metrics in `agent status`
- Pilot volume, triage rate, collaborative refinements and p95 latencies follow the [pilot measurement convention](../../decision-log/2026-12-11-pilot-kpi-evidence.md).

**Strategic Importance:**
Operational necessity; active monitoring is v2.

**Complexity Assessment:**
Low — CLI over existing state.

**Data Ownership:**
Admin audit records.

**Dependencies:**

- Depends on: Agent Session, External Operations Integrity, Repository Workspace
- Provides to: operators

**Team Recommendations:**
One operator.

**Implementation Priority:**
Medium — init and status early.
