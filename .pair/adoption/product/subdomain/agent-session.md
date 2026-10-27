# Agent Session (Core Subdomain)

> Classification: **Core**
> Volatility: **High** — defaulted from classification (Core→High, Supporting→Medium, Generic→Low), human override: none

**Business Purpose:**
Run the agent's work: decide whether a request needs a sandbox and drive jobs and runs to a verified result within budget.

**Key Capabilities:**

- Mention and triage: answer directly or open a job (sandbox yes/no)
- Triage uses read-only tools chosen by the model (GitHub API, the repository's PM tool API, local repository) and answers without a sandbox when enough
- Jobs, generations, runs; one active run per job; resume after crash; resume context
- Budget enforcement hooks and blocks (with Budget Control)

**Strategic Importance:**
Competitive advantage together with Channel Collaboration and Safe Agent Execution: deciding when a sandbox is needed and carrying work to a verified result.

**Complexity Assessment:**
High — lifecycle with three dimensions (phase, execution, block), concurrency, crash recovery.

**Data Ownership:**
Jobs, runs, blocks, triage decisions.

**Dependencies:**

- Depends on: Channel Collaboration, Safe Agent Execution, Repository Workspace, Budget Control, External Operations Integrity
- Provides to: Channel Collaboration (results, questions), Operations Admin (status)

**Team Recommendations:**
Senior backend engineer owning the state machine and its tests.

**Implementation Priority:**
High — the main user-visible flow.
