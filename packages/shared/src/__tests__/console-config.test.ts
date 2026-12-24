import { describe, expect, it } from 'vitest'
import { loadConsoleConfig } from '../console-config.js'

const env = {
  CONSOLE_GOOGLE_CLIENT_ID: 'client-1',
  CONSOLE_GOOGLE_CLIENT_SECRET: 'secret-1',
  CONSOLE_COMPANY_DOMAIN: 'example.com',
  CONSOLE_URL: 'https://console.example',
}

describe('loadConsoleConfig', () => {
  it('reads the four values, with 8-hour sessions by default', () => {
    expect(loadConsoleConfig(env)).toEqual({
      googleClientId: 'client-1',
      googleClientSecret: 'secret-1',
      companyDomain: 'example.com',
      url: 'https://console.example',
      sessionHours: 8,
    })
    expect(loadConsoleConfig({ ...env, CONSOLE_SESSION_HOURS: '2' }).sessionHours).toBe(2)
  })

  it('normalizes the domain to lower case and the URL to its origin', () => {
    const config = loadConsoleConfig({
      ...env,
      CONSOLE_COMPANY_DOMAIN: ' Example.COM ',
      CONSOLE_URL: 'https://Console.example/',
    })
    expect(config.companyDomain).toBe('example.com')
    expect(config.url).toBe('https://console.example')
  })

  it.each(Object.keys(env))('fails without %s, naming it and no value', key => {
    for (const value of [undefined, '', ' ']) {
      const load = () => loadConsoleConfig({ ...env, [key]: value })
      expect(load).toThrow(key)
      expect(load).not.toThrow(/secret-1/)
    }
  })

  it.each([
    ['CONSOLE_URL', 'http://console.example'],
    ['CONSOLE_URL', 'https://console.example/path'],
    ['CONSOLE_URL', 'console.example'],
    ['CONSOLE_COMPANY_DOMAIN', 'ada@example.com'],
    ['CONSOLE_COMPANY_DOMAIN', 'example'],
    ['CONSOLE_SESSION_HOURS', '0'],
    ['CONSOLE_SESSION_HOURS', '-1'],
    ['CONSOLE_SESSION_HOURS', 'abc'],
  ])('rejects %s = %s', (key, value) => {
    expect(() => loadConsoleConfig({ ...env, [key]: value })).toThrow(key)
  })
})
