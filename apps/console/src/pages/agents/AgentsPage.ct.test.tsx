import AxeBuilder from '@axe-core/playwright'
import { expect, test } from '@playwright/experimental-ct-react'
import { ConsoleApp } from '../../App.story'

const user = { email: 'ada@example.com', name: 'Ada Rossi' }
const pi = { id: 'pi', version: '1.4.0', default: true, state: 'active' }
const claude = { id: 'claude-code', version: '2.1.358', default: false }

for (const theme of ['light', 'dark'] as const) {
  test(`agents pass axe and contrast through retry, disable and install in ${theme}`, async ({
    mount,
    page,
  }) => {
    let state = 'failed'
    await page.route('**/api/session', route => route.fulfill({ json: { user } }))
    await page.route('**/api/marketplaces', route => {
      const marketplace = { repo: 'acme/skills', commit: 'a'.repeat(40), plugins: [] }
      return route.fulfill({ json: { marketplaces: [marketplace], channels: [] } })
    })
    await page.route('**/api/agents', route => {
      if (route.request().method() === 'POST') {
        const { action } = route.request().postDataJSON()
        if (action === 'retry') state = 'active'
        if (action === 'disable') state = 'off'
        if (action === 'install') state = 'installing'
        return route.fulfill({ json: { status: 'saved' } })
      }
      const reason = state === 'failed' ? 'Image build failed' : undefined
      return route.fulfill({ json: { agents: [pi, { ...claude, state, reason }] } })
    })
    const app = await mount(<ConsoleApp path='/plugins' theme={theme} />)
    await expect(app.getByRole('table', { name: 'Marketplace' })).toContainText('acme/skills')
    const agents = app.getByRole('table', { name: 'Agents installati' })
    const row = agents.getByRole('row', { name: /Claude Code/ })
    const check = async (text: RegExp) => {
      await expect(row).toContainText(text)
      const { violations, passes } = await new AxeBuilder({ page }).analyze()
      expect(violations).toEqual([])
      expect(passes.map(p => p.id)).toContain('color-contrast')
    }
    await expect(page.locator('html')).toHaveClass(theme)
    await check(/immagine/i)
    await row.getByRole('button', { name: /Riprova/ }).press('Enter')
    await check(/attivo/i)
    await row.getByRole('button', { name: /Disattiva/ }).press('Enter')
    await check(/spento/i)
    await row.getByRole('button', { name: /Installa/ }).press('Enter')
    await check(/installazione in corso/i)
  })
}
