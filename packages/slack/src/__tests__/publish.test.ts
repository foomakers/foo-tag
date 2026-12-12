import { webApi, type App } from '@slack/bolt'
import { describe, expect, it } from 'vitest'
import { BoltSlackPublisher } from '../transport.js'

const reply = { channelId: 'C1', threadTs: '10.1', text: 'denied' }

function rejectingPublisher(error: Error) {
  const postMessage = async () => {
    throw error
  }
  return new BoltSlackPublisher({ client: { chat: { postMessage } } } as unknown as App)
}

describe('BoltSlackPublisher delivery status', () => {
  it.each([
    new webApi.WebAPIRateLimitedError(1),
    new webApi.WebAPIPlatformError({ ok: false, error: 'not_in_channel' }),
  ])('marks an explicit Slack rejection as unsent', async error => {
    await expect(rejectingPublisher(error).publishInThread(reply)).rejects.toMatchObject({
      posted: false,
    })
  })

  it.each([{ syscall: 'connect', code: 'ETIMEDOUT' }, { code: 'UND_ERR_CONNECT_TIMEOUT' }])(
    'marks a timeout during connection setup as unsent',
    async details => {
      const error = new webApi.WebAPIRequestError(Object.assign(new Error('timeout'), details))
      await expect(rejectingPublisher(error).publishInThread(reply)).rejects.toMatchObject({
        posted: false,
      })
    },
  )

  it.each([
    new webApi.WebAPIRequestError(new Error('timeout')),
    new webApi.WebAPIPlatformError({ ok: false, error: 'internal_error' }),
    new webApi.WebAPIPlatformError({ ok: false, error: 'fatal_error' }),
  ])('leaves uncertain outcomes unmarked', async error => {
    await expect(rejectingPublisher(error).publishInThread(reply)).rejects.toBe(error)
    expect(error).not.toHaveProperty('posted')
  })
})
