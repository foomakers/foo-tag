import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { expect, it } from 'vitest'
import { openDb } from '@learnn/shared'
import { PilotActivity, SessionTimings } from '@learnn/session'
import { run } from '../index.js'

it('reads persisted pilot measurements and isolates a broken metric from the operational status', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pilot-'))
  const path = join(dir, 'service.db')
  const db = openDb(path)
  const env = {
    DB_PATH: path,
    SLACK_BOT_TOKEN: 'secret',
    SLACK_APP_TOKEN: 'secret',
    SLACK_SIGNING_SECRET: 'secret',
    SLACK_BOT_USER_ID: 'bot',
    SLACK_BOT_NAME: 'bot',
    ANTHROPIC_API_KEY: 'secret',
    ANTHROPIC_MODEL: 'model',
    LEARNN_TAG_CHANNEL_ID: 'C',
    LEARNN_TAG_REPO: 'org/repo',
  }
  const status = () =>
    run(['status'], {
      env,
      fetch: async () => {
        throw Error('unexpected network')
      },
    })
  try {
    expect((await status()).output).toContain('Triage rate: n=0')
    const activity = new PilotActivity(db)
    activity.completeJob('secret-job')
    activity.useSkill('org/repo', 'secret-skill')
    activity.mention('event1')
    activity.mention('event2')
    activity.answered('event2')
    new SessionTimings(db, () => 5500).capture('event2', 'reaction', 4250)
    const result = await status()
    expect(result.code).toBe(0)
    for (const line of [
      'Jobs completed: 1',
      'Distinct repository skills: 1',
      'Triage rate: 50% (n=2)',
      'First reaction p95: 1.25 s, n=1, low sample (target <=3 s)',
      'First progress p95: n=0',
      'Job-start-ready p95: n=0',
    ])
      expect(result.output).toContain(line)
    expect(result.output).not.toContain('secret')
    db.exec('ALTER TABLE pilot_mentions RENAME COLUMN event_id TO damaged')
    const degraded = await status()
    expect(degraded.code).toBe(0)
    expect(degraded.output).toContain('Pilot KPIs: unavailable')
    expect(degraded.output).toContain('active runs:')
    expect(degraded.output).not.toContain('damaged')
  } finally {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
