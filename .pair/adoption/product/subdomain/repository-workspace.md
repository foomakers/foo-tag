# Repository Workspace (Supporting Subdomain)

> Classification: **Supporting**
> Volatility: **Medium** — defaulted from classification (Core→High, Supporting→Medium, Generic→Low), human override: none

**Business Purpose:**
Give each job a working copy of the channel's repository with its own skills, and know where that repository tracks its issues.

**Key Capabilities:**

- Channel→repository binding
- Per-job clone at a recorded commit
- Skills loaded only from the clone, validated
- Issue tracker resolution from the repository (or asked in the thread)

**Strategic Importance:**
Operational necessity that makes the sandbox meaningful; standard techniques.

**Complexity Assessment:**
Medium — clone time vs the 60 s start target, skill validation, tracker resolution.

**Data Ownership:**
Channel bindings, clone metadata (commit), per-channel tracker answers.

**Dependencies:**

- Depends on: Tool Connectivity (GitHub App clone)
- Provides to: Safe Agent Execution, Collaborative Session

**Team Recommendations:**
Backend engineer.

**Implementation Priority:**
High — needed for the first end-to-end job.
