# Repository Workspace (Supporting Subdomain)

> Classification: **Supporting**
> Volatility: **Medium** — defaulted from classification (Core→High, Supporting→Medium, Generic→Low), human override: none

**Business Purpose:**
Give each job a working copy of the channel's repository with its own skills, and know where that repository tracks its issues.

**Key Capabilities:**

- Per-job clone at a recorded commit
- Save edits, new files, deletions and local commits as one [named patch](../../tech/adr/adr-027-named-sandbox-patches.md) on stop. Exclude ignored files and every `.env*` path. Restore in the original channel on a fresh checkout of that commit.
- Repository skills loaded only from the clone, validated
- Shared skills from plugins of admin-added marketplaces, pinned by commit and switched on per channel; the repository's skill wins a name
- Issue tracker resolution from the repository (or asked in the thread)
- Local copy of each bound repository kept up to date — read source for the coordinator and fast clone source for jobs
- Read-only repository access for the coordinator (local copy or GitHub API)

**Strategic Importance:**
Operational necessity that makes the sandbox meaningful; standard techniques.

**Complexity Assessment:**
Medium — clone time vs the 60 s start target, skill validation, tracker resolution.

**Data Ownership:**
Local repository copies, clone metadata (commit), channel-scoped patch records, per-repository tracker answers, marketplaces with their pin, where each plugin is on.

**Dependencies:**

- Depends on: Tool Connectivity (GitHub App clone)
- Provides to: Safe Agent Execution, Agent Session, Channel Collaboration (repository of a channel)

**Team Recommendations:**
Backend engineer.

**Implementation Priority:**
High — needed for the first end-to-end job.
