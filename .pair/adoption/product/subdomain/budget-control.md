# Budget Control (Supporting Subdomain)

> Classification: **Supporting**
> Volatility: **Medium** — defaulted from classification (Core→High, Supporting→Medium, Generic→Low), human override: none

**Business Purpose:**
Keep model spend bounded per run, per job and per day.

**Key Capabilities:**

- Worst-case cost check before each request
- Cost recorded in integer micro-dollars
- Budget block cleared at midnight Europe/Rome

**Strategic Importance:**
Operational necessity, not differentiating.

**Complexity Assessment:**
Low — three limits; the overshoot bound is the subtle part.

**Data Ownership:**
Budget ledger, tariffs, blocks.

**Dependencies:**

- Depends on: none
- Provides to: Safe Agent Execution (model proxy), Collaborative Session

**Team Recommendations:**
Backend engineer.

**Implementation Priority:**
Medium — required for gate C.
