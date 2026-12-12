import Anthropic from '@anthropic-ai/sdk'

export function anthropicForwarder(apiKey: string, transport?: typeof fetch) {
  if (!apiKey.trim()) throw new Error('model proxy requires a service API key')
  const client = new Anthropic({
    apiKey,
    authToken: null,
    baseURL: 'https://api.anthropic.com',
    maxRetries: 0,
    fetchOptions: { redirect: 'error' },
    logLevel: 'off',
    ...(transport && { fetch: transport }),
  })
  return (body: object, beta: string | undefined, signal: AbortSignal) =>
    client
      .post('/v1/messages?beta=true', {
        body,
        signal,
        headers: beta === undefined ? {} : { 'anthropic-beta': beta },
      })
      .asResponse()
}
