import type { SkillRuntime } from '../skills.js'

/**
 * Skills in Lambda: the repository runtime needs the credential proxy (loopback server + public
 * tunnel), which a short-lived invocation cannot host (owner: #140). The catalogue is reported
 * unavailable and any run fails explicitly, so a `run <skill>` gets the unavailable reply and
 * nothing is started.
 */
export const unavailableSkills: SkillRuntime = {
  skills: { runnable: [], errors: [], unavailable: true },
  executor: { run: async () => ({ status: 'failed', output: '', reason: 'open_failed' }) },
}
