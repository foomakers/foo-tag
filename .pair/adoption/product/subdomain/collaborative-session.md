# Collaborative Session (Core Subdomain)

> Classification: **Core**
> Volatility: **High** — defaulted from classification (Core→High, Supporting→Medium, Generic→Low), human override: none

**Business Purpose:**
Turn a Slack thread into the collaborative frontend of a sandbox: several people steer the same agent session on a repository.

**Key Capabilities:**

- Mention and triage: answer directly or open a job (sandbox yes/no)
- Jobs, generations, runs; inputs from several authorized users; `//` notes
- Commands (`run`, `skills`, `status`, `stop`, `resume`, `redo`, `close`, `reopen`)
- Persistent questions with buttons; resume context

**Strategic Importance:**
Competitive advantage: doing from Slack, together, what one person would do locally.

**Complexity Assessment:**
High — lifecycle with three dimensions (phase, execution, block), concurrency, crash recovery, multi-user input ordering.

**Data Ownership:**
Conversations, inputs, jobs, runs, questions, blocks.

**Dependencies:**

- Depends on: Slack Messaging, Safe Agent Execution, Repository Workspace, Budget Control, External Operations Integrity
- Provides to: Operations Admin (status)

**Team Recommendations:**
Senior backend engineer owning the state machine and its tests.

**Implementation Priority:**
High — the main user-visible flow.
