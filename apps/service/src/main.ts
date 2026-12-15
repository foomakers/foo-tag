[Input Router] Notes on /Users/gianlucacarucci5/projects/pair-worktrees/learnn-tag/45/apps/service/src/main.ts. Haiku (a helper model) read this file for this task and wrote these notes.
Text file, 623 lines. Haiku read all 623 lines. Refs like L120-L140 are line numbers in the real file.

**Task-critical**

- The only merge conflict is in `main()`, L604-L613. Markers: `<<<<<<< HEAD` at L604, `=======` at L610, `>>>>>>> origin/main` at L613.
- HEAD side (L605-L609) calls `startCommands({...}, runtime ?? shared)`. `shared` is not defined in `main()`. `main()` destructures `runtimeFor` at L574. So HEAD side does not compile here.
- origin/main side (L611-L612) builds `commands` and calls `resolveReady(await startCommands(commands, runtime ?? runtimeFor))`. This matches the scope of `main()`.
- Taking main's version means deleting L604-L610 and L613 (markers and HEAD block), keeping L611-L612. Check that `startCommands` returns a value `resolveReady` accepts (`deferred<Started>()` at L579).
- Config/channel binding names used in this file: `config.channels` (L374, L433, L495, L545), `channels.repo`, `channelId`, `config.commandAllowlist` (L513), `config.anthropic` (L278), `config.slack.botName` (L547), `config.dbPath` (L564).

**Structure (whole file, L1-L623)**

- L1-L78: imports. Notable: `routedBacklogApi` from `./backlog-selection.js` (L9), `trackerRouting` from `./tracker-route.js` (L76), `startCommands`, `UNBOUND`, `SkillRuntime` from `./skills.js` (L78), `linearRefinementProposal` and `refinementProposal` from `@learnn/session` (L68-69), `RefinementRoute` (L70).
- L80: `const RECOVERY_INTERVAL_MS = 60_000`.
- L83-L95: `strict(raw)`. Wraps reads, throws `ConnectorError` on `HTTP <n>`.
- L98-L101: `replayRepo(q, channels)`. Resolves repo from payload or channel binding.
- L103-L108: `replayQuery(q)`.
- L111-L153: `scheduleRecovery(o)`. Uses `setInterval` at L146, `.unref()` at L152.
- L155-L162: `notifier(refs)`.
- L163-L167: `openThreadInputs(db)`.
- L169-L185: `threadHooks(deps, publisher)`.
- L187: `type Stores`.
- L189-L206: `slackHooks(...)`.
- L208-L222: `SandboxDeps` type, `sandboxFor(...)`.
- L224: `QUESTION_TTL_MS` (24h).
- L227-L266: `questionBroker(...)`.
- L268-L276: `jobWiring(...)`.
- L278-L292: `coordinatorFor(db, {apiKey, model})`.
- L295-L304: `runScope(...)`.
- L306-L311: `channelAllowlist(db, {channels})`. Calls `runAllowlistMigration` and `seedFromConfig`.
- L313-L322: `pilotState(db, config, logger)`.
- L324-L331: `mentionBase(...)`.
- L334-L356: `backlogFor(...)`.
- L358-L359: `memoryProposals` (const arrow).
- L361-L383: `checkedProvider(...)`. Logs `sandbox.unavailable` at L379.
- L385-L386: `withTeam`.
- L389-L426: `publishSkillVia(...)`.
- L428: `type Checkout`.
- L431-L444: `checkoutsFor({channels})`. One lazy checkout per repo.
- L447-L476: `bindingRuntime(...)`. Logs `skills.unavailable` at L461.
- L478-L521: `wireJobControl(...)`. Builds `runtimes` map at L494-L506, returns `runtimeFor` at L519.
- L523: `type Started`.
- L525-L531: `deferred<T>()`.
- L533-L553: `recover(deps)`.
- L556: `strictBacklog` const.
- L558-L618: `export async function main(config, db, runtime?)`. Defaults at L563-L565. Conflict at L604-L613. Ends with `slack.app.start()` at L616 and a started log at L617. This is about 57 lines, so it may exceed a lint function-length limit. Helpers are the likely fix.
- L620-L623: top-level `main().catch(...)`. Logs `learnn-tag service failed to start`, sets `process.exitCode = 1`.

**Other notes**

- No log data in this file. Only code.
- Lint-limit candidates by length: `main()` (L562-L618), `wireJobControl` (L483-L521), `questionBroker` (L227-L266), `publishSkillVia` (L389-L426).
- Shadowing or ordering: `lifecycle` (L601), `memory` (L603), and `hooks` (L600) are used inside `dispatch` (L580-L599) before their declarations. This works because the closure runs later, but keep it in mind if lint flags use-before-define.

These notes cover the whole file and were written for this task. You do not need to read the file again to check them.
Read exact lines of /Users/gianlucacarucci5/projects/pair-worktrees/learnn-tag/45/apps/service/src/main.ts (offset and limit, for example offset 120, limit 40) only when you must quote exact text, or right before you Edit or Write this file. A range under 100 lines and under about 2,000 tokens; if the lines are long, use a smaller limit, for example 10, passes through as exact text.
Reading this file again, or a range of 100 lines or more or over about 2,000 tokens, returns these same notes. For the exact text of all of it, ask the person to type /input-router full, then read it again.