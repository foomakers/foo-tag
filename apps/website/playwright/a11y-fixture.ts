import AxeBuilder from '@axe-core/playwright'
import { expect, test as base } from '@playwright/experimental-ct-react'

export type Mode = 'light' | 'dark'

type Fixtures = { setMode: (mode: Mode) => Promise<void>; checkA11y: () => Promise<void> }

export const test = base.extend<Fixtures>({
  setMode: async ({ page }, use) => {
    await use(async mode => {
      await page.evaluate(async m => {
        document.documentElement.classList.toggle('dark', m === 'dark')
        await new Promise(requestAnimationFrame)
        await Promise.all(document.getAnimations().map(a => a.finished))
      }, mode)
    })
  },
  checkA11y: async ({ page }, use) => {
    await use(async () => {
      const results = await new AxeBuilder({ page })
        .disableRules(['landmark-one-main', 'page-has-heading-one', 'region'])
        .analyze()
      expect(results.violations).toEqual([])
    })
  },
})
export { expect }
