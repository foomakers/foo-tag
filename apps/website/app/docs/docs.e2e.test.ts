import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from '../../playwright/e2e-fixture'
import { redirects } from '../../redirects.mjs'
import { renderRedirects } from '../../scripts/redirects-file.mjs'

test('a docs page loads', async ({ page }) => {
  const res = await page.goto('/docs/getting-started/slack')
  expect(res?.status()).toBe(200)
  await expect(page.locator('h1')).toHaveText('Use it in Slack')
})

test('the sidebar button fits on narrow screens', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 800 })
  await page.goto('/docs/operations/deploy')
  await page.evaluate(() => document.fonts.ready)
  expect(await page.evaluate(() => document.documentElement.scrollWidth === innerWidth)).toBe(true)
  const menu = page.getByRole('button', { name: 'Toggle Sidebar' })
  await expect(menu).toBeInViewport({ ratio: 1 })
  await menu.click()
  await expect(page.getByRole('link', { name: 'Security model', exact: true })).toBeVisible()
})

test('sidebar navigates between pages', async ({ page }) => {
  await page.goto('/docs')
  const sidebar = page.getByRole('complementary')
  await sidebar.getByRole('link', { name: 'How it works', exact: true }).click()
  await expect(page).toHaveURL('/docs/concepts/how-it-works/')
  await sidebar.getByRole('link', { name: 'Security model', exact: true }).click()
  await expect(page).toHaveURL('/docs/concepts/security/')
  await expect(page.locator('h1')).toHaveText('Security model')
})

test('search returns a result', async ({ page }) => {
  await page.goto('/docs')
  const dialog = page.getByRole('dialog')
  // the trigger works only once hydrated: retry the shortcut until the dialog opens
  await expect(async () => {
    await page.keyboard.press('ControlOrMeta+k')
    await expect(dialog).toBeVisible({ timeout: 1_000 })
  }).toPass()
  await dialog.getByRole('textbox').fill('credential proxy')
  await dialog.getByRole('button', { name: 'Security model', exact: true }).first().click()
  await expect(page).toHaveURL(/\/docs\/concepts\/security\/(#.*)?$/)
})

test('/llms.txt is served', async ({ request }) => {
  const res = await request.get('/llms.txt')
  expect(res.status()).toBe(200)
  expect(await res.text()).toContain('/docs/')
})

test('/llms-full.txt is served', async ({ request }) => {
  const res = await request.get('/llms-full.txt')
  expect(res.status()).toBe(200)
  expect(await res.text()).toContain('# ')
})

test('the build-time search index is emitted', async ({ request }) => {
  const res = await request.get('/search.json')
  expect(res.status()).toBe(200)
  expect(await res.text()).toContain('Security model')
})

// The static server does not apply _redirects (Cloudflare Pages does): assert the generated file and that every target exists.
test('every redirect is in _redirects and its target is served', async ({ request }) => {
  const file = readFileSync(join(process.cwd(), 'out', '_redirects'), 'utf8')
  expect(file).toBe(renderRedirects(redirects))
  for (const r of redirects) {
    expect(file).toContain(`${r.source} ${r.destination} 301`)
    expect((await request.get(r.destination)).status(), r.destination).toBe(200)
  }
})
