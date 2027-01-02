// Synthetic OAuth endpoint and browser for the isolated Linux integration probe.
import assert from 'node:assert/strict'
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
} from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const issuer = 'https://auth.openai.com'
const resource = 'https://api.openai.com/v1'
const scope = 'openid resource.invoke chatgpt.tokens.use.direct'
const keyFile = root => join(root, 'synthetic-issuer.pem')
export const memberRegistration = { clientId: 'oaiapp_synthetic', accountId: 'synthetic-bob' }
export const memberUid = 27501
export const vmHostId = 'urn:uuid:59f94532-51f3-4e0d-8956-e8bc7df2f0e7'
const localHostId = 'urn:uuid:1bf26f10-77ca-4ba4-906b-b5d090ad805d'

function syntheticJwt(key, claims) {
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url')
  const body = encode({ alg: 'RS256', kid: 'offline' }) + '.' + encode(claims)
  return body + '.' + sign('sha256', Buffer.from(body), key).toString('base64url')
}

export async function syntheticIssuer(root) {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  await writeFile(keyFile(root), privateKey.export({ type: 'pkcs8', format: 'pem' }), {
    mode: 0o600,
    flag: 'wx',
  })
  return async (url, init) => {
    switch (String(url)) {
      case issuer + '/.well-known/jwks.json':
        return Response.json({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'offline' }] })
      case issuer + '/.well-known/openid-configuration':
        return Response.json({ revocation_endpoint: issuer + '/api/accounts/oauth/revoke' })
      case issuer + '/api/accounts/oauth/revoke':
        assert.equal(new URLSearchParams(String(init.body)).get('token'), 'synthetic-renewable')
        return new Response(null)
      default:
        throw Error('Unexpected offline provider URL')
    }
  }
}

function exchangeSyntheticCode(body, authorization, key) {
  const args = new URLSearchParams(String(body))
  assert.equal(args.get('client_id'), memberRegistration.clientId)
  assert.equal(args.get('resource'), resource)
  assert.equal(args.get('code'), 'synthetic-code')
  assert.equal(
    createHash('sha256').update(args.get('code_verifier')).digest('base64url'),
    authorization.get('code_challenge'),
  )
  const iat = Math.floor(Date.now() / 1000)
  const claims = { iss: issuer, sub: memberRegistration.accountId, iat, exp: iat + 600 }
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
    access_token: syntheticJwt(key, {
      ...claims,
      aud: resource,
      scope,
      client_id: memberRegistration.clientId,
    }),
  })
}

export async function syntheticMemberLogin(root, signal) {
  const key = createPrivateKey(await readFile(keyFile(root)))
  const jwk = createPublicKey(key).export({ format: 'jwk' })
  let authorization
  return {
    hostId: localHostId,
    returning: memberRegistration,
    signal,
    async openBrowser(url) {
      assert.equal(url.origin, issuer)
      assert.equal(url.searchParams.get('ext_agent_host_id'), localHostId)
      authorization = url.searchParams
      const callback = new URL(authorization.get('redirect_uri'))
      assert.equal(callback.hostname, '127.0.0.1')
      callback.searchParams.set('state', authorization.get('state'))
      callback.searchParams.set('code', 'synthetic-code')
      assert.equal((await fetch(callback, { signal })).status, 200)
    },
    async fetch(url, init) {
      if (String(url) === issuer + '/.well-known/jwks.json')
        return Response.json({ keys: [{ ...jwk, kid: 'offline' }] })
      if (String(url) === issuer + '/.well-known/openid-configuration')
        return Response.json({ revocation_endpoint: issuer + '/api/accounts/oauth/revoke' })
      if (String(url) === issuer + '/api/accounts/oauth/revoke') return new Response(null)
      assert.equal(String(url), issuer + '/api/accounts/oauth/token')
      return exchangeSyntheticCode(init.body, authorization, key)
    },
  }
}
