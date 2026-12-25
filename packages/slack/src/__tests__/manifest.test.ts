import { describe, expect, it } from 'vitest'
import { BOT_SCOPES, slackManifestUrl } from '../manifest.js'

const REQUEST_URL = 'https://ingress.example/'

const manifestOf = (link: string) =>
  JSON.parse(new URL(link).searchParams.get('manifest_json') ?? 'null')

describe('create-from-manifest link (AC2)', () => {
  it('opens Slack on a new app', () => {
    const url = new URL(slackManifestUrl(REQUEST_URL))
    expect(url.origin + url.pathname).toBe('https://api.slack.com/apps')
    expect(url.searchParams.get('new_app')).toBe('1')
  })

  it('asks for the scopes and events the adapter uses', () => {
    const { oauth_config, settings, features } = manifestOf(slackManifestUrl(REQUEST_URL))
    expect(oauth_config.scopes).toEqual({ bot: [...BOT_SCOPES] })
    expect([...BOT_SCOPES].sort()).toEqual([
      'app_mentions:read',
      'channels:history',
      'channels:read',
      'chat:write',
      'files:write',
      'groups:history',
      'groups:read',
      'reactions:write',
    ])
    expect(settings.event_subscriptions.bot_events).toEqual([
      'app_mention',
      'message.channels',
      'message.groups',
    ])
    expect(features.bot_user.display_name).toBe('FooTag')
  })

  it('sends events and button clicks to the ingress over HTTP', () => {
    const { settings } = manifestOf(slackManifestUrl(REQUEST_URL))
    expect(settings.event_subscriptions.request_url).toBe(REQUEST_URL)
    expect(settings.interactivity).toEqual({ is_enabled: true, request_url: REQUEST_URL })
    expect(settings.socket_mode_enabled).toBe(false)
  })

  it('carries no secret', () => {
    expect(decodeURIComponent(slackManifestUrl(REQUEST_URL))).not.toMatch(/token"|secret|xox|xapp/i)
  })
})
