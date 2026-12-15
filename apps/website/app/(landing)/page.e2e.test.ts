import { expect, test } from '../../playwright/e2e-fixture'

test('landing loads and its primary CTA reaches the docs', async ({ page }) => {
  await page.goto('/')
  await expect(page.locator('h1')).toBeVisible()
  await page.locator('main a[href="/docs/getting-started"]').first().click()
  await expect(page).toHaveURL('/docs/getting-started')
  await expect(page.locator('h1')).toContainText('Getting started')
})
