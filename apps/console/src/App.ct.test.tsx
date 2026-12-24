import AxeBuilder from '@axe-core/playwright'
import { expect, test } from '@playwright/experimental-ct-react'
import { ConsoleApp } from './App.story'

const user = { email: 'ada@example.com', name: 'Ada Rossi' }
const screens = [
  { name: 'sign-in', path: '/sign-in', heading: 'Accedi alla console' },
  { name: 'sign-in retry', path: '/sign-in?error=retry', heading: 'Accedi alla console' },
  { name: 'signed out', path: '/sign-in?signed-out=1', heading: 'Accedi alla console' },
  { name: 'access refused', path: '/access-refused', heading: 'Accesso rifiutato' },
  { name: 'shell', path: '/', heading: 'Dashboard' },
]

for (const theme of ['light', 'dark'] as const) {
  for (const { name, path, heading } of screens) {
    test(`${name} passes axe, contrast included, in ${theme}`, async ({ mount, page }) => {
      await page.route('**/api/session', route => route.fulfill({ json: { user } }))
      const app = await mount(<ConsoleApp path={path} theme={theme} />)
      await expect(app.getByRole('heading', { level: 1, name: heading })).toBeVisible()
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
