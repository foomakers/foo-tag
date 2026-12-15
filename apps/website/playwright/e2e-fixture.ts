import { expect, test as base } from '@playwright/test'

/** Every e2e test runs offline: requests leaving localhost are aborted and fail the test. */
export const test = base.extend({
  context: async ({ context }, use) => {
    const external: string[] = []
    await context.route('**/*', route => {
      const url = route.request().url()
      if (['localhost', '127.0.0.1'].includes(new URL(url).hostname)) return route.continue()
      external.push(url)
      return route.abort()
    })
    await use(context)
    expect(external, 'external network requests').toEqual([])
  },
})
export { expect }
