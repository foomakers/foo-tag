import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { expect, it } from 'vitest'
import { PilotActivity, SessionTimings } from '@learnn/session'
import { renderPilotKpis } from './render.js'
import { run } from '../index.js'
import { readPorts } from '../ports.js'
import {
  openDb,
  sessionStore,
  SqliteInputStore,
  SqlitePublishLedger,
  runPublishLedgerMigration,
} from '@learnn/storage-sqlite'

it('renders a closed multi-author refinement and switches sample labels at five observations', async () => {
  const db = openDb(':memory:')
  try {
    const thread = { teamId: 'T', channelId: 'C', threadTs: 'thread' }
    const inputs = new SqliteInputStore(db)
    for (const id of ['one', 'two'])
      await inputs.register({ ...thread, eventId: id, authorId: id, text: 'work' })
    runPublishLedgerMigration(db)
    await new SqlitePublishLedger(db).record('closed', thread)
    const timing = new SessionTimings(sessionStore(db), () => 6000)
    for (const id of ['1', '2', '3', '4']) await timing.capture(id, 'progress', 4000)
    expect(await renderPilotKpis(readPorts(db))).toContain(
      'Collaborative refinements: 1 (target >=5)',
    )
    expect(await renderPilotKpis(readPorts(db))).toContain(
      'First progress p95: 2 s, n=4, low sample',
    )
    await timing.capture('5', 'progress', 3000)
    expect(await renderPilotKpis(readPorts(db))).toContain(
      'First progress p95: 3 s, n=5 (target <=15 s)',
    )
  } finally {
    db.close()
  }
})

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
    const activity = new PilotActivity(sessionStore(db))
    await activity.completeJob('secret-job')
    await activity.useSkill('org/repo', 'secret-skill')
    await activity.mention('event1')
    await activity.mention('event2')
    await activity.answered('event2')
    await new SessionTimings(sessionStore(db), () => 5500).capture('event2', 'reaction', 4250)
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
