import AxeBuilder from '@axe-core/playwright'
import { expect, test } from '../playwright/e2e-fixture'

const PAGES = ['/', '/it', '/docs', '/docs/getting-started/slack', '/it/docs/concepts/security']
const MODES = ['light', 'dark'] as const

for (const path of PAGES)
  for (const mode of MODES)
    test(`${path} has no WCAG 2.1 AA violation (${mode})`, async ({ page }) => {
      await page.emulateMedia({ colorScheme: mode, reducedMotion: 'reduce' })
      await page.goto(path)
      await expect(page.locator('html')).toHaveClass(
        mode === 'dark' ? /\bdark\b/ : /^(?!.*\bdark\b)/,
      )
      const { violations } = await new AxeBuilder({ page })
        .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
        .analyze()
      expect(
        violations.map(v => `${v.id}: ${v.nodes.map(n => n.target.join(' ')).join(', ')}`),
      ).toEqual([])
    })
