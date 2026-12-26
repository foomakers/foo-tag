import AxeBuilder from '@axe-core/playwright'
import { expect, test } from '@playwright/experimental-ct-react'
import { ConsoleApp } from './App.story'

const user = { email: 'ada@example.com', name: 'Ada Rossi' }
const chatUser = { id: 'U0123', platform: 'Slack' }
const users = [
  { ...user, id: 'g-1', platforms: ['Slack', 'Telegram'], orgAdmin: true, adminOf: [] },
  {
    id: 'g-2',
    email: 'bob@example.com',
    name: 'Bob Neri',
    platforms: [],
    orgAdmin: false,
    adminOf: [],
  },
]
const screens: { name: string; path: string; heading: string; preview?: object }[] = [
  { name: 'sign-in', path: '/sign-in', heading: 'Accedi alla console' },
  { name: 'sign-in retry', path: '/sign-in?error=retry', heading: 'Accedi alla console' },
  { name: 'signed out', path: '/sign-in?signed-out=1', heading: 'Accedi alla console' },
  { name: 'access refused', path: '/access-refused', heading: 'Accesso rifiutato' },
  { name: 'shell', path: '/nessuna', heading: 'Pagina non trovata' },
  {
    name: 'link',
    path: '/link#t',
    heading: 'Collega identità',
    preview: { json: { status: 'confirm', user: chatUser } },
  },
  {
    name: 'link already there',
    path: '/link#t',
    heading: 'Collega identità',
    preview: { json: { status: 'linked', user: chatUser } },
  },
  {
    name: 'link refused',
    path: '/link#t',
    heading: 'Collega identità',
    preview: { status: 400, json: { error: 'invalid_link' } },
  },
]

for (const theme of ['light', 'dark'] as const) {
  for (const { name, path, heading, preview } of screens) {
    test(`${name} passes axe, contrast included, in ${theme}`, async ({ mount, page }) => {
      await page.route('**/api/session', route => route.fulfill({ json: { user } }))
      await page.route('**/api/link/preview', route => route.fulfill(preview ?? { status: 404 }))
      const app = await mount(<ConsoleApp path={path} theme={theme} />)
      await expect(app.getByRole('heading', { level: 1, name: heading })).toBeVisible()
      if (preview) await expect(app.getByRole('main')).toContainText(/U0123|nuovo link/)
      await expect(page.locator('html')).toHaveClass(theme)
      const { violations, passes } = await new AxeBuilder({ page }).analyze()
      expect(violations).toEqual([])
      expect(passes.map(p => p.id)).toContain('color-contrast')
    })
  }
}

for (const theme of ['light', 'dark'] as const) {
  test(`users and roles passes axe, refusal included, in ${theme}`, async ({ mount, page }) => {
    await page.route('**/api/session', route => route.fulfill({ json: { user } }))
    await page.route('**/api/users', route => route.fulfill({ json: { users, channels: ['C1'] } }))
    await page.route('**/api/roles', route =>
      route.fulfill({ status: 409, json: { error: 'last_org_admin' } }),
    )
    const app = await mount(<ConsoleApp path='/utenti' theme={theme} />)
    const ada = app.getByRole('table', { name: 'Utenti' }).getByRole('row', { name: /Ada/ })
    await ada.getByRole('combobox').focus()
    await page.keyboard.press('Tab')
    await page.keyboard.press('Enter')
    await expect(app.getByRole('alert')).toContainText('almeno un admin org')
    await expect(page.locator('html')).toHaveClass(theme)
    const { violations, passes } = await new AxeBuilder({ page }).analyze()
    expect(violations).toEqual([])
    expect(passes.map(p => p.id)).toContain('color-contrast')
  })
}

const providers = {
  defaultModel: 'claude-example',
  subscriptions: ['opencode-go'],
  providers: [
    {
      id: 'openai',
      key: { source: 'console', hint: '7f2a' },
      on: true,
      models: [{ id: 'gpt-example', inputLimit: 100_000 }],
      capUsd: 150,
    },
    { id: 'openrouter', key: null, on: false, models: [], capUsd: null },
  ],
}
const connectors = {
  channels: ['C1', 'C2'],
  connectors: [
    {
      id: 'crm',
      preset: false,
      url: 'https://mcp.example.com/mcp',
      key: { source: 'console', hint: '19cd' },
      on: true,
      status: 'revoked',
      tools: [
        { name: 'get_account', read: true, enabled: true },
        { name: 'create_account', read: false, enabled: false },
      ],
      channels: ['C1'],
    },
    {
      id: 'notion',
      preset: true,
      key: null,
      on: false,
      status: 'available',
      tools: [],
      channels: [],
    },
  ],
}

for (const theme of ['light', 'dark'] as const) {
  test(`Provider AI passes axe, refused key included, in ${theme}`, async ({ mount, page }) => {
    await page.route('**/api/session', route => route.fulfill({ json: { user } }))
    await page.route('**/api/providers', route =>
      route.request().method() === 'POST'
        ? route.fulfill({ status: 422, json: { error: 'key_refused' } })
        : route.fulfill({ json: providers }),
    )
    const app = await mount(<ConsoleApp path='/provider-ai' theme={theme} />)
    await expect(app.getByRole('table', { name: 'Provider' })).toContainText('••••7f2a')
    expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([])
    await app.getByRole('button', { name: 'Modifica: OpenAI' }).click()
    const dialog = page.getByRole('dialog', { name: 'OpenAI' })
    await dialog.getByLabel('Chiave API').fill('example-key-0001')
    await dialog.getByRole('button', { name: 'Salva' }).click()
    await expect(dialog).toContainText('rifiutato la chiave')
    const { violations, passes } = await new AxeBuilder({ page }).analyze()
    expect(violations).toEqual([])
    expect(passes.map(p => p.id)).toContain('color-contrast')
  })

  test(`Connectors passes axe, panel and error included, in ${theme}`, async ({ mount, page }) => {
    await page.route('**/api/session', route => route.fulfill({ json: { user } }))
    await page.route('**/api/connectors', route =>
      route.request().method() === 'POST'
        ? route.fulfill({ status: 422, json: { error: 'no_tools' } })
        : route.fulfill({ json: connectors }),
    )
    const app = await mount(<ConsoleApp path='/connectors' theme={theme} />)
    await app.getByRole('button', { name: 'Aggiorna chiave: crm' }).click()
    const panel = app.getByRole('region', { name: 'crm · tool e permessi' })
    await expect(panel.getByRole('heading')).toBeFocused()
    await panel.getByRole('button', { name: 'Salva' }).click()
    await expect(app.getByRole('alert')).toContainText('nessuno dei tool')
    const { violations, passes } = await new AxeBuilder({ page }).analyze()
    expect(violations).toEqual([])
    expect(passes.map(p => p.id)).toContain('color-contrast')
  })
}

const githubApp = {
  source: 'console',
  appId: '81042',
  environmentAppId: '81016',
  name: 'Atlante Demo',
  installUrl: 'https://github.com/apps/atlante-demo/installations/new',
  repositories: [
    { repo: 'officina-demo/catalogo', status: 'verified' },
    { repo: 'officina-demo/pagamenti', status: 'blocked', cause: 'not-installed' },
    { repo: 'officina-demo/ricerca', status: 'unknown' },
  ],
}

for (const theme of ['light', 'dark'] as const) {
  test(`GitHub App passes axe through access, refusal and removal in ${theme}`, async ({
    mount,
    page,
  }) => {
    const accessible = async () => {
      const { violations, passes } = await new AxeBuilder({ page }).analyze()
      expect(violations).toEqual([])
      expect(passes.map(p => p.id)).toContain('color-contrast')
    }
    await page.route('**/api/session', route => route.fulfill({ json: { user } }))
    await page.route('**/api/github-app', route =>
      route.request().method() === 'POST'
        ? route.fulfill({ status: 422, json: { error: 'key_refused' } })
        : route.fulfill({ json: githubApp }),
    )
    const app = await mount(<ConsoleApp path='/connectors/github-app' theme={theme} />)
    await expect(page.locator('html')).toHaveClass(theme)
    await expect(app.getByRole('main')).toContainText('1 su 3 con accesso verificato')
    await accessible()

    const replace = app.getByRole('button', { name: 'Sostituisci credenziali' })
    await replace.press('Enter')
    await expect(app.getByLabel('App ID')).toBeFocused()
    const pem = '-----BEGIN KEY-----\nabc\n-----END KEY-----'
    await app.getByLabel('Nuova chiave privata').fill(pem)
    const request = page.waitForRequest(r => r.method() === 'POST')
    await app.getByRole('button', { name: 'Salva e verifica' }).press('Enter')
    const { appId, privateKey } = (await request).postDataJSON()
    expect(appId).toBe('81042')
    // A single-line field turns the line breaks into spaces: the server ignores both.
    expect(privateKey.replace(/\s/g, '')).toBe(pem.replace(/\s/g, ''))
    await expect(app.getByRole('alert')).toContainText('non corrispondono')
    await accessible()
    await app.getByRole('button', { name: 'Annulla' }).press('Enter')
    await expect(replace).toBeFocused()

    const remove = app.getByRole('button', { name: 'Rimuovi' })
    await remove.press('Enter')
    await expect(app.getByRole('heading', { name: /Rimuovere le credenziali/ })).toBeFocused()
    await accessible()
    await app.getByRole('button', { name: 'Annulla' }).press('Enter')
    await expect(remove).toBeFocused()
  })

  test(`GitHub App not configured passes axe in ${theme}`, async ({ mount, page }) => {
    await page.route('**/api/session', route => route.fulfill({ json: { user } }))
    await page.route('**/api/github-app', route =>
      route.fulfill({ json: { source: null, repositories: [] } }),
    )
    const app = await mount(<ConsoleApp path='/connectors/github-app' theme={theme} />)
    await expect(app.getByRole('main')).toContainText('Non configurata')
    await expect(page.locator('html')).toHaveClass(theme)
    expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([])
  })
}

test('GitHub App fits a 390 px screen, source and access before the guide', async ({
  mount,
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.route('**/api/session', route => route.fulfill({ json: { user } }))
  await page.route('**/api/github-app', route => route.fulfill({ json: githubApp }))
  const app = await mount(<ConsoleApp path='/connectors/github-app' theme='light' />)
  const top = async (name: string) => {
    const box = await app.getByRole('region', { name }).boundingBox()
    expect(box?.width).toBeGreaterThan(300)
    return box?.y ?? 0
  }
  const source = await top('Configurazione attiva')
  const access = await top('Repository collegati')
  const guide = await top('Installazione su GitHub')
  expect(source).toBeLessThan(access)
  expect(access).toBeLessThan(guide)
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  )
})

const ok = (value: unknown) => ({ available: true, value })
const missing = { available: false }
const thread = {
  channelId: 'C1',
  threadTs: '1.0',
  platform: 'Slack',
  repo: 'learnn/website',
  sandbox: 'docker-pi',
  lastActivityAt: '2026-12-24T09:42:00.000Z',
}
const operational = { state: 'operational', clients: ['Slack', 'Telegram'], down: [] }
const dashboards: { name: string; shows: string; body: object }[] = [
  {
    name: 'filled',
    shows: 'Bloccato',
    body: {
      status: operational,
      work: {
        scope: 'all',
        threads: ok(['running', 'queued', 'blocked'].map(state => ({ ...thread, state }))),
      },
      costs: ok({
        month: '2026-12',
        providers: [
          { provider: 'anthropic', usedUsd: 123, capUsd: 150 },
          { provider: 'openrouter', usedUsd: 14 },
        ],
      }),
      alerts: ok([
        { kind: 'cap', provider: 'anthropic', reached: false, spentUsd: 123, capUsd: 150 },
        { kind: 'connector', connector: 'linear', reason: 'revoked' },
      ]),
    },
  },
  {
    name: 'empty and unlinked',
    shows: 'Account chat non collegato',
    body: {
      status: operational,
      work: { scope: 'unlinked', threads: ok([]) },
      costs: ok({ month: '2026-12', providers: [] }),
      alerts: ok([]),
    },
  },
  {
    name: 'degraded and unavailable',
    shows: 'Degradato',
    body: {
      status: { ...operational, state: 'degraded', down: ['Telegram', 'storage'] },
      work: { scope: 'all', threads: missing },
      costs: missing,
      alerts: missing,
    },
  },
]

const tuneView = {
  settings: {
    model: { value: 'claude-opus', level: 'thread' },
    effort: { value: 'medium', level: 'org' },
    connectors: { value: ['linear'], level: 'thread' },
    environment: { level: 'thread', id: 'e-old', name: 'Old', valid: false },
  },
  defaults: {
    model: { value: 'claude-sonnet', level: 'org' },
    effort: { value: 'medium', level: 'org' },
    connectors: { value: ['linear', 'posthog'], level: 'channel' },
    environment: { level: 'org', id: 'e-1', name: 'Web', valid: true },
  },
  allowed: {
    models: ['claude-sonnet', 'claude-opus'],
    efforts: ['low', 'medium', 'high'],
    connectors: ['linear', 'posthog'],
    withoutEffort: [],
    environments: [{ id: 'e-1', name: 'Web' }],
  },
}
const narrowed = { ...tuneView.allowed, models: ['claude-sonnet'] }
const linkUrl = 'https://console.example/link#t'
const repository = {
  value: 'learnn/website',
  defaultRepo: 'learnn/learnn',
  allowed: ['learnn/learnn', 'learnn/website'],
  locked: false,
}
const installUrl = 'https://github.com/apps/footag/installations/new'
const appMissing = {
  ...{ error: 'repository_refused', repo: 'learnn/website', problem: 'app-missing' },
  ...{ cause: 'not-installed', installUrl },
}
const tuneStates: { name: string; view: object; save?: object; shows: RegExp }[] = [
  { name: 'saved', view: { json: tuneView }, save: { json: { status: 'sent' } }, shows: /inviato/ },
  {
    name: 'with a value refused',
    view: { json: tuneView },
    save: { status: 422, json: { error: 'invalid_value', allowed: narrowed } },
    shows: /non più consentito/,
  },
  {
    name: 'with a repository refused',
    view: { json: { ...tuneView, repository } },
    save: { status: 422, json: appMissing },
    shows: /GitHub App non è installata su learnn\/website/,
  },
  {
    name: 'with the repository locked',
    view: { json: { ...tuneView, repository: { ...repository, locked: true } } },
    shows: /apri un nuovo thread/,
  },
  {
    name: 'with a Managed Agents sandbox',
    view: {
      json: {
        ...{ ...tuneView, repository: { ...repository, locked: true } },
        locked: { agent: 'managed-agents', environment: 'Web', model: 'claude-opus', effort: null },
      },
    },
    shows: /Sandbox creata.*restano fissi/s,
  },
  {
    name: 'with a pi sandbox',
    view: {
      json: {
        ...{ ...tuneView, repository: { ...repository, locked: true } },
        locked: { agent: 'pi', environment: 'Web' },
      },
    },
    shows: /Sandbox creata.*prossima esecuzione/s,
  },
  { name: 'refused', view: { status: 403, json: { error: 'refused' } }, shows: /non valido/ },
  {
    name: 'before the account link',
    view: { status: 409, json: { error: 'link_required', linkUrl } },
    shows: /collega la tua identità/,
  },
]

for (const theme of ['light', 'dark'] as const) {
  for (const { name, shows, body } of dashboards) {
    test(`dashboard ${name} passes axe in ${theme}`, async ({ mount, page }) => {
      await page.route('**/api/session', route => route.fulfill({ json: { user } }))
      await page.route('**/api/dashboard', route => route.fulfill({ json: body }))
      const app = await mount(<ConsoleApp path='/' theme={theme} />)
      await expect(app.getByRole('main')).toContainText(shows)
      await expect(page.locator('html')).toHaveClass(theme)
      const { violations, passes } = await new AxeBuilder({ page }).analyze()
      expect(violations).toEqual([])
      expect(passes.map(p => p.id)).toContain('color-contrast')
    })
  }
  for (const { name, view, save, shows } of tuneStates) {
    test(`Tune ${name} passes axe, contrast included, in ${theme}`, async ({ mount, page }) => {
      await page.route('**/api/session', route => route.fulfill({ json: { user } }))
      await page.route('**/api/tune/view', route => route.fulfill(view))
      await page.route('**/api/tune/save', route => route.fulfill(save ?? { status: 404 }))
      const app = await mount(<ConsoleApp path='/tune#t' theme={theme} />)
      if (save) {
        await expect(app.getByRole('combobox', { name: 'Modello' })).toHaveValue('claude-opus')
        await app.getByRole('button', { name: 'Salva' }).click()
      }
      await expect(app.getByRole('main')).toContainText(shows)
      await expect(page.locator('html')).toHaveClass(theme)
      const { violations, passes } = await new AxeBuilder({ page }).analyze()
      expect(violations).toEqual([])
      expect(passes.map(p => p.id)).toContain('color-contrast')
    })
  }
}

const channel = {
  channelId: 'C1',
  platform: 'Slack',
  defaults: {
    ...{ model: 'gone', connectors: ['crm'] },
    ...{ repos: ['learnn/learnn', 'learnn/website'], defaultRepo: 'learnn/learnn' },
  },
  allowed: {
    models: ['claude-a'],
    efforts: ['low', 'high'],
    connectors: ['linear', 'crm'],
    environments: [{ id: 'e-1', name: 'Web' }],
  },
  environment: { level: 'channel', id: 'e-old', name: 'Old', valid: false },
  editable: true,
  staleModel: true,
  admins: [{ id: 'U0001', name: 'Bob Neri' }],
  allowlist: [{ id: 'U0002' }],
}

for (const theme of ['light', 'dark'] as const) {
  for (const editable of [true, false]) {
    const name = editable ? 'edited and refused' : 'read-only'
    test(`channels ${name} passes axe in ${theme}`, async ({ mount, page }) => {
      await page.route('**/api/session', route => route.fulfill({ json: { user } }))
      await page.route('**/api/channels', route =>
        route.request().method() === 'PUT'
          ? route.fulfill({
              status: 422,
              json: { error: 'not_allowed', allowed: channel.allowed },
            })
          : route.fulfill({ json: { channels: [{ ...channel, editable }], linkable: [] } }),
      )
      const app = await mount(<ConsoleApp path='/canali' theme={theme} />)
      await app.getByRole('button', { name: editable ? /Modifica/ : /Vedi/ }).press('Enter')
      if (editable) {
        await app.getByRole('checkbox', { name: 'linear' }).press('Space')
        await app.getByRole('button', { name: 'Salva' }).press('Enter')
        await expect(app.getByRole('alert').filter({ hasText: 'claude-a' })).toBeVisible()
      } else await expect(app.getByText('Sola lettura')).toBeVisible()
      await expect(page.locator('html')).toHaveClass(theme)
      const { violations, passes } = await new AxeBuilder({ page }).analyze()
      expect(violations).toEqual([])
      expect(passes.map(p => p.id)).toContain('color-contrast')
    })
  }
}

const environment = {
  id: 'e-1',
  name: 'Web',
  agent: 'pi',
  provider: 'anthropic',
  model: 'gone',
  setupScript: 'pnpm install',
  variables: [{ name: 'NODE_ENV', value: 'test' }],
  orgDefault: true,
  invalid: { field: 'model', allowed: ['claude-a'] },
  network: { level: 'allowlist', domains: ['github.com'] },
}
const choices = [{ provider: 'anthropic', models: ['claude-a'] }]

for (const theme of ['light', 'dark'] as const) {
  test(`OpenCode Go row and refused replacement pass axe in ${theme}`, async ({ mount, page }) => {
    const subscription = {
      id: 'opencode-go',
      on: true,
      models: ['glm-5.3'],
      key: { source: 'console', hint: 'f410' },
    }
    await page.route('**/api/session', route => route.fulfill({ json: { user } }))
    await page.route('**/api/providers', route =>
      route.fulfill({ json: { ...providers, subscription } }),
    )
    await page.route('**/api/subscriptions', route =>
      route.fulfill({ status: 422, json: { error: 'key_refused' } }),
    )
    const app = await mount(<ConsoleApp path='/provider-ai' theme={theme} />)
    const row = app.getByRole('row', { name: /OpenCode Go/ })
    await expect(row).toContainText('••••f410')
    await expect(page.locator('html')).toHaveClass(theme)
    const check = async () => {
      const { violations, passes } = await new AxeBuilder({ page }).analyze()
      expect(violations).toEqual([])
      expect(passes.map(p => p.id)).toContain('color-contrast')
    }
    await check()
    await row.getByRole('button', { name: /Modifica/ }).press('Enter')
    const dialog = page.getByRole('dialog', { name: /OpenCode Go/ })
    await dialog.getByLabel('Credenziale').fill('fixture-replacement')
    await dialog.getByRole('button', { name: 'Salva' }).press('Enter')
    await expect(dialog).toContainText('rifiutato la chiave')
    await check()
  })

  test(`OpenCode Go selection in a new pi environment passes axe in ${theme}`, async ({
    mount,
    page,
  }) => {
    const go = { provider: 'opencode-go', models: ['glm-5.3'] }
    const agents = { pi: [...choices, go], 'managed-agents': choices }
    await page.route('**/api/session', route => route.fulfill({ json: { user } }))
    await page.route('**/api/environments', route =>
      route.fulfill({ json: { environments: [], agents, efforts: ['high'], editable: true } }),
    )
    const app = await mount(<ConsoleApp path='/ambienti' theme={theme} />)
    await app.getByRole('button', { name: 'Nuovo ambiente' }).press('Enter')
    await app.getByRole('combobox', { name: 'Provider' }).selectOption({ label: 'OpenCode Go' })
    await expect(app.getByRole('combobox', { name: 'Modello di default' })).toHaveValue('glm-5.3')
    await expect(page.locator('html')).toHaveClass(theme)
    const { violations, passes } = await new AxeBuilder({ page }).analyze()
    expect(violations).toEqual([])
    expect(passes.map(p => p.id)).toContain('color-contrast')
  })
}

for (const theme of ['light', 'dark'] as const) {
  for (const editable of [true, false]) {
    const name = editable ? 'edited and refused' : 'read-only'
    test(`environments ${name} passes axe in ${theme}`, async ({ mount, page }) => {
      await page.route('**/api/session', route => route.fulfill({ json: { user } }))
      await page.route('**/api/environments', route =>
        route.request().method() === 'PUT'
          ? route.fulfill({
              status: 422,
              json: { error: 'secret', field: 'variables', variable: 'API_TOKEN', rule: 'name' },
            })
          : route.fulfill({
              json: {
                environments: [environment, { ...environment, id: 'e-2', name: 'Api' }],
                agents: { pi: choices, 'managed-agents': choices },
                efforts: ['low', 'high'],
                editable,
              },
            }),
      )
      const app = await mount(<ConsoleApp path='/ambienti' theme={theme} />)
      await app.getByRole('button', { name: editable ? 'Modifica Web' : 'Vedi Web' }).press('Enter')
      await expect(app.getByRole('textbox', { name: 'Domini consentiti' })).toBeVisible()
      if (editable) {
        await app.getByRole('textbox', { name: /Variabili/ }).fill('API_TOKEN=x')
        await app.getByRole('button', { name: 'Salva' }).press('Enter')
        await expect(app.getByRole('alert').filter({ hasText: 'API_TOKEN' })).toBeVisible()
      } else await expect(app.getByText('Sola lettura')).toBeVisible()
      await expect(page.locator('html')).toHaveClass(theme)
      const { violations, passes } = await new AxeBuilder({ page }).analyze()
      expect(violations).toEqual([])
      expect(passes.map(p => p.id)).toContain('color-contrast')
    })
  }
}

for (const theme of ['light', 'dark'] as const) {
  test(`auto-stop refused on pi, automatic on Managed Agents, pass axe in ${theme}`, async ({
    mount,
    page,
  }) => {
    const passesAxe = async () =>
      expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([])
    const managed = { ...environment, id: 'e-2', name: 'Managed', agent: 'managed-agents' }
    await page.route('**/api/session', route => route.fulfill({ json: { user } }))
    await page.route('**/api/environments', route =>
      route.request().method() === 'PUT'
        ? route.fulfill({ status: 422, json: { error: 'invalid_field', field: 'autoStopMinutes' } })
        : route.fulfill({
            json: {
              environments: [environment, managed],
              agents: { pi: choices, 'managed-agents': choices },
              efforts: ['low', 'high'],
              editable: true,
            },
          }),
    )
    const app = await mount(<ConsoleApp path='/ambienti' theme={theme} />)
    await app.getByRole('button', { name: 'Modifica Web' }).press('Enter')
    await app.getByRole('textbox', { name: 'Auto-stop (minuti)' }).fill('241')
    await app.getByRole('button', { name: 'Salva' }).press('Enter')
    await expect(app.getByRole('alert').filter({ hasText: 'da 0 a 240' })).toBeVisible()
    await passesAxe()
    await app.getByRole('button', { name: 'Modifica Managed' }).press('Enter')
    await expect(app.getByRole('textbox', { name: 'Auto-stop' })).toHaveValue('automatico')
    await passesAxe()
  })
}

for (const theme of ['light', 'dark'] as const) {
  test(`a repository is saved, then one without the App refused, in ${theme}`, async ({
    mount,
    page,
  }) => {
    const saves: { repos: string[]; defaultRepo?: string }[] = []
    await page.route('**/api/session', route => route.fulfill({ json: { user } }))
    await page.route('**/api/channels', route => {
      if (route.request().method() !== 'PUT')
        return route.fulfill({ json: { channels: [{ ...channel, staleModel: false }] } })
      saves.push(route.request().postDataJSON())
      return route.fulfill(
        saves.length === 1
          ? { json: { status: 'saved' } }
          : { status: 422, json: { ...appMissing, repo: 'learnn/new' } },
      )
    })
    const app = await mount(<ConsoleApp path='/canali' theme={theme} />)
    await app.getByRole('button', { name: /Modifica/ }).press('Enter')
    const list = app.getByRole('textbox', { name: 'Repo ammessi' })
    await list.focus()
    await list.evaluate((e: HTMLTextAreaElement) => e.setSelectionRange(99, 99))
    await page.keyboard.press('Enter')
    await page.keyboard.type('learnn/new')
    await app.getByRole('combobox', { name: 'Repo di default' }).selectOption('learnn/new')
    await app.getByRole('button', { name: 'Salva' }).press('Enter')
    await expect(app.getByRole('status')).toContainText('salvati')
    const repos = ['learnn/learnn', 'learnn/website', 'learnn/new']
    expect(saves[0]).toMatchObject({ repos, defaultRepo: 'learnn/new' })
    await app.getByRole('button', { name: 'Salva' }).press('Enter')
    await expect(app.getByRole('alert').getByRole('link')).toHaveAttribute('href', installUrl)
    await expect(page.locator('html')).toHaveClass(theme)
    const { violations, passes } = await new AxeBuilder({ page }).analyze()
    expect(violations).toEqual([])
    expect(passes.map(p => p.id)).toContain('color-contrast')
  })
}

for (const theme of ['light', 'dark'] as const) {
  test(`linking a channel passes axe, name and refusal included, in ${theme}`, async ({
    mount,
    page,
  }) => {
    await page.route('**/api/session', route => route.fulfill({ json: { user } }))
    await page.route('**/api/channels', route =>
      route.fulfill({ json: { channels: [channel], linkable: ['slack', 'telegram'] } }),
    )
    await page.route('**/api/channels/lookup', route =>
      route.fulfill({ json: { name: 'release' } }),
    )
    await page.route('**/api/channels/link', route =>
      route.fulfill({ status: 409, json: { error: 'already_linked' } }),
    )
    const app = await mount(<ConsoleApp path='/canali' theme={theme} />)
    await app.getByRole('button', { name: '+ Collega canale' }).press('Enter')
    const dialog = page.getByRole('dialog', { name: 'Collega canale' })
    await dialog.getByLabel('ID canale').fill('C0123')
    await page.keyboard.press('Enter')
    await expect(dialog.getByRole('status')).toContainText('#release')
    await dialog.getByRole('button', { name: 'Conferma collegamento' }).press('Enter')
    await expect(dialog.getByRole('alert')).toContainText('già collegato')
    await expect(page.locator('html')).toHaveClass(theme)
    const { violations, passes } = await new AxeBuilder({ page }).analyze()
    expect(violations).toEqual([])
    expect(passes.map(p => p.id)).toContain('color-contrast')
    await page.keyboard.press('Escape')
    await expect(dialog).toBeHidden()
    await expect(app.getByRole('button', { name: '+ Collega canale' })).toBeFocused()
  })
}

const setupState = {
  slack: null,
  telegram: false,
  provider: null,
  next: 'slack',
  manifestUrl: 'https://api.slack.com/apps?new_app=1&manifest_json=%7B%7D',
}
const bot = { source: 'console', botName: 'FooTag' }
const newProvider = { id: 'anthropic', key: null, on: false, models: [], capUsd: null }
const savedProvider = { ...newProvider, key: { source: 'console', hint: '7f2a' }, on: true }
const setupScreens: { name: string; setup: object; provider: object; shows: string }[] = [
  {
    name: 'provider step',
    setup: { json: { ...setupState, slack: bot, next: 'provider' } },
    provider: newProvider,
    shows: 'Primo provider AI',
  },
  {
    name: 'summary',
    setup: { json: { ...setupState, slack: bot, provider: 'anthropic', next: null } },
    provider: savedProvider,
    shows: 'chiave ••••7f2a',
  },
  {
    name: 'refused role',
    setup: { status: 403, json: { error: 'org_admin_required' } },
    provider: newProvider,
    shows: 'Serve un admin org',
  },
]

for (const theme of ['light', 'dark'] as const) {
  test(`setup Slack step passes axe, missing permissions included, in ${theme}`, async ({
    mount,
    page,
  }) => {
    const scopes = ['files:write', 'reactions:write']
    await page.route('**/api/session', route => route.fulfill({ json: { user } }))
    await page.route('**/api/setup', route => route.fulfill({ json: setupState }))
    await page.route('**/api/setup/slack', route =>
      route.fulfill({ status: 422, json: { error: 'missing_scope', scopes } }),
    )
    const app = await mount(<ConsoleApp path='/setup' theme={theme} />)
    await app.getByLabel('Bot User OAuth Token').fill('example-token')
    await expect(page.locator('html')).toHaveClass(theme)
    expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([])
    await app.getByLabel('Signing Secret').fill('example-secret')
    await page.keyboard.press('Enter')
    await expect(app.getByRole('alert')).toContainText('files:write e reactions:write')
    const { violations, passes } = await new AxeBuilder({ page }).analyze()
    expect(violations).toEqual([])
    expect(passes.map(p => p.id)).toContain('color-contrast')
  })

  for (const { name, setup, provider, shows } of setupScreens) {
    test(`setup ${name} passes axe in ${theme}`, async ({ mount, page }) => {
      const list = { defaultModel: '', providers: [provider], subscriptions: [] }
      await page.route('**/api/session', route => route.fulfill({ json: { user } }))
      await page.route('**/api/setup', route => route.fulfill(setup))
      await page.route('**/api/providers', route => route.fulfill({ json: list }))
      const app = await mount(<ConsoleApp path='/setup' theme={theme} />)
      await expect(app.getByRole('main')).toContainText(shows)
      await expect(page.locator('html')).toHaveClass(theme)
      const { violations, passes } = await new AxeBuilder({ page }).analyze()
      expect(violations).toEqual([])
      expect(passes.map(p => p.id)).toContain('color-contrast')
    })
  }
}

test('is set in the brand font', async ({ mount, page }) => {
  const app = await mount(<ConsoleApp path='/sign-in' theme='light' />)
  await expect(app.getByRole('heading', { level: 1 })).toHaveCSS('font-family', /^"?Manrope/)
  expect(
    await page.evaluate(async () => {
      await document.fonts.ready
      return [...document.fonts].some(f => /Manrope/.test(f.family) && f.status === 'loaded')
    }),
  ).toBe(true)
})

test('an expired session leads to sign-in', async ({ mount, page }) => {
  await page.route('**/api/session', route => route.fulfill({ status: 401, json: {} }))
  await mount(<ConsoleApp path='/canali' theme='light' />)
  await expect(page).toHaveTitle('/sign-in?return=%2Fcanali')
})

const pin = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678'
const nextPin = 'b2c3d4e5f60718293a4b5c6d7e8f901234567890'
const skillsOf = (...names: string[]) => names.map(name => ({ name }))
const agents = [
  { id: 'pi', version: '1.4.0', default: true, state: 'active' },
  { id: 'claude-code', version: '2.1.358', default: false, state: 'installing' },
]
const marketplaces = {
  marketplaces: [
    {
      repo: 'officina-demo/skills',
      commit: pin,
      plugins: [
        { name: 'planning', scope: 'all', skills: skillsOf('plan', 'refine', 'next'), errors: [] },
        { name: 'release-notes', scope: ['C1'], skills: skillsOf('notes'), errors: [] },
        {
          name: 'data-analyst',
          scope: 'off',
          skills: [{ name: 'Query', refused: 'HTTP 400: name must be lowercase' }],
          errors: [{ skill: 'report', reason: 'missing SKILL.md manifest' }],
        },
        {
          ...{ name: 'external', scope: 'off', skills: [], errors: [] },
          unsupported: 'external-source',
        },
      ],
    },
  ],
  channels: [
    { id: 'C1', name: 'product', platform: 'Slack' },
    { id: 'C2', name: 'eng', platform: 'Slack' },
  ],
}
const update = {
  ...{ from: pin, commit: nextPin, added: ['onboarding'] },
  dropped: [{ plugin: 'release-notes', on: true }],
  changed: [{ plugin: 'planning', added: ['retro'], changed: ['plan'], dropped: [] }],
}

for (const theme of ['light', 'dark'] as const) {
  test(`Plugins passes axe through its dialogs in ${theme}`, async ({ mount, page }) => {
    const accessible = async () => {
      const { violations, passes } = await new AxeBuilder({ page }).analyze()
      expect(violations).toEqual([])
      expect(passes.map(p => p.id)).toContain('color-contrast')
    }
    await page.route('**/api/session', route => route.fulfill({ json: { user } }))
    await page.route('**/api/agents', route => route.fulfill({ json: { agents } }))
    await page.route('**/api/marketplaces', route =>
      route.request().method() === 'POST'
        ? route.fulfill({
            status: 422,
            json: { error: 'app_missing', cause: 'not-installed', installUrl },
          })
        : route.fulfill({ json: marketplaces }),
    )
    await page.route('**/api/marketplaces/preview', route => route.fulfill({ json: update }))
    await page.route('**/api/marketplaces/plugins', route =>
      route.fulfill({ status: 422, json: { error: 'unknown_channel' } }),
    )
    const app = await mount(<ConsoleApp path='/plugins' theme={theme} />)
    const marketplace = app.getByRole('table', { name: 'Marketplace' })
    await expect(marketplace).toContainText('a1b2c3d')
    await expect(app.getByRole('table', { name: 'Agents installati' })).toContainText('Claude Code')
    await expect(page.locator('html')).toHaveClass(theme)
    await accessible()

    await app.getByRole('button', { name: '+ Marketplace git' }).press('Enter')
    const add = page.getByRole('dialog', { name: 'Aggiungi marketplace' })
    await add.getByLabel('Repository GitHub').fill('officina-demo/altro')
    await add.getByRole('button', { name: 'Aggiungi' }).press('Enter')
    await expect(add.getByRole('link')).toHaveAttribute('href', installUrl)
    await accessible()
    await page.keyboard.press('Escape')

    const edit = app.getByRole('button', { name: 'Modifica release-notes' })
    await edit.press('Enter')
    const scope = page.getByRole('dialog', { name: 'release-notes' })
    await expect(scope.getByRole('checkbox', { name: '#product' })).toBeChecked()
    await scope.getByRole('button', { name: 'Salva' }).press('Enter')
    await expect(scope.getByRole('alert')).toContainText('non è più collegato')
    await accessible()
    await page.keyboard.press('Escape')
    await expect(edit).toBeFocused()

    await marketplace.getByRole('button', { name: /^Aggiorna/ }).press('Enter')
    const compare = page.getByRole('dialog', { name: /^Aggiorna/ })
    await expect(compare.getByRole('button', { name: 'Fissa b2c3d4e' })).toBeVisible()
    await accessible()
  })

  test(`Plugins refused to another role passes axe in ${theme}`, async ({ mount, page }) => {
    await page.route('**/api/session', route => route.fulfill({ json: { user } }))
    await page.route('**/api/agents', route => route.fulfill({ status: 403, json: {} }))
    await page.route('**/api/marketplaces', route => route.fulfill({ status: 403, json: {} }))
    const app = await mount(<ConsoleApp path='/plugins' theme={theme} />)
    await expect(app.getByRole('alert')).toContainText('Solo un admin org')
    await expect(page.locator('html')).toHaveClass(theme)
    expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([])
  })
}
