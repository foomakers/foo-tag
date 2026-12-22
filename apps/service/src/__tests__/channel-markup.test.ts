import { describe, expect, it } from 'vitest'
import { presentSkillUnavailable, renderMemoryProposal } from '@learnn/collaboration'
import { plainText } from '@learnn/shared'
import { toMrkdwn } from '@learnn/slack'
import { cases, source } from './markup-cases.js'

/** Bytes posted to Slack before the formatting moved to the adapter (F2). */
const SLACK = {
  unavailable:
    "Skill `x`&lt;!channel&gt;`y&amp;` isn't available in this repository, so I didn't run anything. Send `skills` to see what I can run.",
  list: 'Runnable skills:\n• `&lt;!here&gt;` — connectors: &lt;!channel&gt;, a&amp;b',
  budget:
    ':no_entry: Budget block: &lt;x&gt;. The request was not sent to the model. Budget blocks clear at midnight (Europe/Rome).',
  connector:
    '`&lt;@U1&gt;` is unavailable: key revoked — a new key is needed. Its skills are blocked; queued work is kept.',
  uncertain:
    ':warning: 1 uncertain operation — outcome unknown, not repeated automatically:\n• #1 `a&lt;b&amp;` — `agent op 1 retry` or `agent op 1 link <external-ref>`',
  status:
    'Conversation status:\n• Repository: `a/b`\n• Channel: C1\n• Pending inputs: 0\n• Budget: run $0.00 · job $0.00 · day $0.00\n• Budget blocks: &lt;s&gt; (r&amp;)\n• Connector `&lt;c&gt;`: available, queued: 0\n:warning: 1 uncertain operation — outcome unknown, not repeated automatically:\n• #2 `t&gt;` — `agent op 2 link <external-ref>` (no idempotency key: link only)',
  result: 'Done\n\n*Writes made:*\n• Created — <https://x/1|T & 1>\n\n*Issues:*\n• <https://x/2|B>',
  proposal:
    'Repository memory proposal from <@U1> · <https://app.slack.com/archives/C1/p1740000000123456|source thread>\nSuggested change to AGENTS.md or a file under .pair/adoption/:\n&lt;!channel&gt; &amp; wait\nApply this suggestion through a pull request.',
}

describe('core text is channel-neutral; Slack renders it (F2)', () => {
  it.each(Object.keys(SLACK) as (keyof typeof SLACK)[])('%s: Slack bytes unchanged', name => {
    expect(toMrkdwn(cases()[name]!)).toBe(SLACK[name])
  })

  it('plain text outside Slack is readable: no entities, no markers', () => {
    for (const text of Object.values(cases())) {
      const plain = plainText(text!)
      expect(plain).not.toMatch(/&(amp|lt|gt);|[\u2060-\u2064]/)
    }
    expect(plainText(cases().unavailable!)).toBe(
      "Skill `x`<!channel>`y&` isn't available in this repository, so I didn't run anything. Send `skills` to see what I can run.",
    )
    expect(plainText(cases().proposal!)).toBe(
      'Repository memory proposal from @U1 · source thread\nSuggested change to AGENTS.md or a file under .pair/adoption/:\n<!channel> & wait\nApply this suggestion through a pull request.',
    )
  })

  it('untrusted input cannot forge or close a marker', () => {
    for (const forged of ['\u2063<!channel>', '\u2064U9\u2063', '\u2061x\u2060C\u2060T\u2063']) {
      expect(toMrkdwn(presentSkillUnavailable(forged))).not.toMatch(/<[!@h]/)
      const proposal = renderMemoryProposal({ change: forged }, { ...source, authorId: forged })
      expect(toMrkdwn(proposal!.text).match(/</g)).toHaveLength(2)
    }
  })

  it('already-rendered text (rows stored before F2) is not escaped twice', () => {
    expect(toMrkdwn(SLACK.unavailable)).toBe(SLACK.unavailable)
  })
})
