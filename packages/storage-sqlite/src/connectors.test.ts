import { describe, expect, it } from 'vitest'
import { openSqliteStorage } from './storage.js'

describe('connectors adapter: driver error inside an atomic method', () => {
  it('recoverRunning fails as a whole: the error surfaces and no row is requeued', async () => {
    const { db, ports, close } = openSqliteStorage()
    const { queue } = ports.connectors
    await queue.enqueue('github', 'a')
    await queue.enqueue('linear', 'b')
    await queue.claim('github')
    await queue.claim('linear')
    db.exec(`CREATE TRIGGER fail BEFORE UPDATE ON connector_queue WHEN NEW.payload = 'b'
             BEGIN SELECT RAISE(ABORT, 'driver failure'); END`)
    await expect(queue.recoverRunning()).rejects.toThrow('driver failure')
    expect(
      db.prepare(`SELECT payload FROM connector_queue WHERE status = 'running' ORDER BY id`).all(),
    ).toEqual([{ payload: 'a' }, { payload: 'b' }])
    await close()
  })
})
