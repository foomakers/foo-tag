# Channel Collaboration (Core Subdomain)

> Classification: **Core**
> Volatility: **High** — defaulted from classification (Core→High, Supporting→Medium, Generic→Low), human override: none

**Business Purpose:**
Make a Slack channel and its threads the place where several people work together with the agent on a repository.

**Key Capabilities:**

- Channel with its configuration: allowed repositories, optional default; one repository per thread
- Channel members and allowlist per channel; authorization by Slack user ID
- Thread conversation: inputs from several users, ordering, `//` notes between people, edited and deleted messages, other bots ignored
- Progress and result presentation (one coalesced progress message, result published once)
- Questions with buttons bound to job, action, expiry and expected state
- Command parsing (`run`, `skills`, `status`, `stop`, `resume`, `redo`, `close`, `reopen`, `close refusal`)

**Strategic Importance:**
Competitive advantage: collaboration in the thread is what distinguishes FooTag from a personal local agent.

**Complexity Assessment:**
High — multi-user input ordering and deduplication, message edits after consumption, button authorization and expiry.

**Data Ownership:**
Channel bindings and channel configuration, channel allowlists, thread inputs, questions, button bindings.

**Dependencies:**

- Depends on: Slack Messaging (transport), Agent Session (jobs and runs for repository work)
- Provides to: Agent Session (ordered inputs and commands), Operations Admin (channel configuration)

**Team Recommendations:**
Senior backend engineer owning conversation rules and their tests.

**Implementation Priority:**
High — the collaborative channel is needed before the sandbox adds value.
