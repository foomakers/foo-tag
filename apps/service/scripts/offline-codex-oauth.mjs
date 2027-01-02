// Synthetic OAuth endpoint and browser for the isolated Linux integration probe.
import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'

const issuer = 'https://auth.openai.com'
const resource = 'https://api.openai.com/v1'
const scope = 'openid resource.invoke chatgpt.tokens.use.direct'
export const memberRegistration = { clientId: 'oaiapp_synthetic', accountId: 'synthetic-bob' }
export const memberUid = 27501
export const vmHostId = 'urn:uuid:59f94532-51f3-4e0d-8956-e8bc7df2f0e7'
const localHostId = 'urn:uuid:1bf26f10-77ca-4ba4-906b-b5d090ad805d'

function syntheticJwt(key, claims) {
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url')
  const body = encode({ alg: 'RS256', kid: 'offline' }) + '.' + encode(claims)
  return body + '.' + sign('sha256', Buffer.from(body), key).toString('base64url')
}

export function syntheticIssuer(onGrant = () => {}, onRevoke = () => {}) {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const usedCodes = new Set()
  return async (url, init) => {
    switch (String(url)) {
      case issuer + '/.well-known/jwks.json':
        return Response.json({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'offline' }] })
      case issuer + '/.well-known/openid-configuration':
        return Response.json({ revocation_endpoint: issuer + '/api/accounts/oauth/revoke' })
      case issuer + '/api/accounts/oauth/token':
        return exchangeSyntheticCode(init.body, privateKey, usedCodes, onGrant)
      case issuer + '/api/accounts/oauth/revoke':
        assert.equal(new URLSearchParams(String(init.body)).get('token'), 'synthetic-renewable')
        await onRevoke()
        return new Response(null)
      default:
        throw Error('Unexpected offline provider URL')
    }
  }
}

function exchangeSyntheticCode(body, key, usedCodes, onGrant) {
  const args = new URLSearchParams(String(body))
  assert.equal(args.get('client_id'), memberRegistration.clientId)
  assert.equal(args.get('resource'), resource)
  const code = args.get('code')
  assert.ok(code && !usedCodes.has(code))
  usedCodes.add(code)
  const authorization = new URLSearchParams(Buffer.from(code, 'base64url').toString())
  assert.equal(args.get('grant_type'), 'authorization_code')
  assert.equal(args.get('redirect_uri'), authorization.get('redirect_uri'))
  assert.equal(
    createHash('sha256').update(args.get('code_verifier')).digest('base64url'),
    authorization.get('code_challenge'),
  )
  const iat = Math.floor(Date.now() / 1000)
  const claims = { iss: issuer, sub: memberRegistration.accountId, iat, exp: iat + 600 }
  const accessToken = syntheticJwt(key, {
    ...claims,
    aud: resource,
    scope,
    client_id: memberRegistration.clientId,
  })
  onGrant(accessToken)
  return Response.json({
    token_type: 'Bearer',
    scope,
    expires_in: 600,
    refresh_token: 'synthetic-renewable',
    id_token: syntheticJwt(key, {
      ...claims,
      nonce: authorization.get('nonce'),
      aud: memberRegistration.clientId,
    }),
    access_token: accessToken,
  })
}

export function syntheticMemberLogin(signal) {
  return {
    hostId: localHostId,
    returning: memberRegistration,
    signal,
    async openBrowser(url) {
      assert.equal(url.origin, issuer)
      assert.equal(url.searchParams.get('ext_agent_host_id'), localHostId)
      const callback = new URL(url.searchParams.get('redirect_uri'))
      assert.equal(callback.hostname, '127.0.0.1')
      // The fixture carries provider-side authorization metadata in the synthetic code.
      callback.searchParams.set('state', url.searchParams.get('state'))
      callback.searchParams.set(
        'code',
        Buffer.from(url.searchParams.toString()).toString('base64url'),
      )
      assert.equal((await fetch(callback, { signal })).status, 200)
    },
  }
}
