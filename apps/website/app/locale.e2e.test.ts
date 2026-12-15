import { expect, test } from '../playwright/e2e-fixture'

const languages = [
  ['it', 'Usarlo in Slack', 'Modello di sicurezza'],
  ['es', 'Usarlo en Slack', 'Security model'],
  ['de', 'In Slack nutzen', 'Security model'],
  ['fr', 'L’utiliser dans Slack', 'Security model'],
] as const

test('all localized routes are exported with translated (or fallback) page titles', async ({
  request,
}) => {
  for (const [locale, slack, security] of languages) {
    for (const [path, title] of [
      ['', 'LearnnTag'],
      ['/docs/getting-started/slack', slack],
      ['/docs/concepts/security', security],
    ]) {
      const response = await request.get(`/${locale}${path}`)
      expect(response.status(), `/${locale}${path}`).toBe(200)
      const html = await response.text()
      expect(html).toContain(title)
      expect(html).toContain(`<html lang="${locale}"`)
    }
  }
})

test('mobile landing controls support keyboard focus and language switching', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 800 })
  await page.goto('/fr')
  const header = page.locator('header')
  const github = header.getByRole('link', { name: 'GitHub' })
  await expect(github).toHaveAttribute('href', 'https://github.com/learnn-com/learnn-tag')
  await expect(github.locator('svg')).toBeInViewport({ ratio: 1 })
  const select = header.getByRole('combobox', { name: 'Langue' })
  await expect(select).toBeInViewport({ ratio: 1 })
  await expect(select.getByRole('option')).toHaveText([
    '🇬🇧 English',
    '🇮🇹 Italiano',
    '🇪🇸 Español',
    '🇩🇪 Deutsch',
    '🇫🇷 Français',
  ])
  await expect(select.locator('option:checked')).toHaveText('🇫🇷 Français')
  await page.keyboard.press('Tab')
  await expect(select).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(github).toBeFocused()
  await select.selectOption('en')
  await expect(page).toHaveURL('/')
  await expect(header.getByRole('combobox', { name: 'Language' })).toHaveValue('en')
})

test('keeps the docs route when switching languages; untranslated pages fall back', async ({
  page,
}) => {
  const path = '/docs/getting-started/slack?from=home'
  await page.goto(path)
  await page.getByRole('combobox', { name: 'Language' }).selectOption('it')
  await expect(page).toHaveURL('/it' + path)
  await expect(page.locator('h1')).toHaveText('Usarlo in Slack')
  await expect(page.locator('html')).toHaveAttribute('lang', 'it')
  await page.goto('/de/docs/concepts/security')
  await expect(page.locator('h1')).toHaveText('Security model')
  await expect(page.getByText('Diese Seite ist derzeit auf Englisch verfügbar.')).toBeVisible()
})

test('localized search stays in the selected language', async ({ page }) => {
  await page.goto('/it/docs')
  const dialog = page.getByRole('dialog')
  await expect(async () => {
    await page.keyboard.press('ControlOrMeta+k')
    await expect(dialog).toBeVisible({ timeout: 1_000 })
  }).toPass()
  await dialog.getByRole('textbox').fill('sandbox')
  await expect(dialog.getByRole('button', { name: 'Modello di sicurezza' }).first()).toBeVisible()
})
