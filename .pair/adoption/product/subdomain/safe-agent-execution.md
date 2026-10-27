# Safe Agent Execution (Core Subdomain)

> Classification: **Core**
> Volatility: **High** — defaulted from classification (Core→High, Supporting→Medium, Generic→Low), human override: none

**Business Purpose:**
Run an agent on a repository and company tools without ever exposing a key, a network path or the service's data to the code that runs.

**Key Capabilities:**

- One Docker container per job, fail-closed isolation profile
- Credential proxy: grant check, key injection, allowed operations, limits
- Model proxy: temporary capability, budget check, single provider
- Grants per skill and per user

**Strategic Importance:**
Competitive advantage: the trust that makes it acceptable to give an agent company repositories and tools.

**Complexity Assessment:**
High — container isolation, socket-only proxies, token binding, failure-injection tests; gate B can invalidate the approach.

**Data Ownership:**
Run capabilities (job, run, generation, expiry), grants, proxy audit records (method, path, outcome, bytes, no bodies).

**Dependencies:**

- Depends on: Repository Workspace (clone and skills mounted), Tool Connectivity (allowed operations), External Operations Integrity (operations rows), Budget Control (model budget)
- Provides to: Collaborative Session (run results)

**Team Recommendations:**
Senior backend engineer with container-security experience; every change to proxies or the isolation profile is security-reviewed.

**Implementation Priority:**
High — never removed; proven at gate B before anything is built on it.
