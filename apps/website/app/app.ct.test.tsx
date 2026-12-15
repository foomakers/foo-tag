import { DARK, LIGHT } from '@learnn/brand/colors'
import { expect, test, type Mode } from '../playwright/a11y-fixture'
import { DocsApp } from './docs-app.story'

const modes: [Mode, typeof LIGHT][] = [
  ['light', LIGHT],
  ['dark', DARK],
]

const rgb = (hex: string): string => {
  const n = parseInt(hex.slice(1), 16)
  return `rgb(${n >> 16}, ${(n >> 8) & 255}, ${n & 255})`
}

for (const [mode, palette] of modes) {
  test.describe(mode, () => {
    test('Fumadocs colors resolve to brand tokens', async ({ mount, page, setMode }) => {
      const component = await mount(<DocsApp />)
      await setMode(mode)
      await expect(page.locator('body')).toHaveCSS('background-color', rgb(palette.bg))
      await expect(page.locator('body')).toHaveCSS('color', rgb(palette.text))
      const swatch = component.getByTestId('swatch')
      await expect(swatch).toHaveCSS('background-color', rgb(palette.primary))
      await expect(swatch).toHaveCSS('color', rgb(palette.primaryFg))
      await expect(swatch).toHaveCSS('border-top-color', rgb(palette.border))
      await expect(component.getByTestId('card')).toHaveCSS('background-color', rgb(palette.bg))
      await expect(component.getByTestId('muted')).toHaveCSS('color', rgb(palette.muted))
    })

    test('passes axe', async ({ mount, setMode, checkA11y }) => {
      await mount(<DocsApp />)
      await setMode(mode)
      await checkA11y()
    })
  })
}

test('uses the brand typography', async ({ mount, page }) => {
  await mount(<DocsApp />)
  await expect(page.locator('body')).toHaveCSS('font-family', /Manrope/)
})

test('navbar shows the logo linking home and a GitHub link', async ({ mount }) => {
  const component = await mount(<DocsApp />)
  const home = component.getByRole('link', { name: 'LearnnTag' }).first()
  await expect(home).toHaveAttribute('href', '/')
  await expect(home.getByRole('img', { name: 'LearnnTag' })).toBeVisible()
  await expect(component.getByRole('link', { name: 'GitHub' }).first()).toHaveAttribute(
    'href',
    'https://github.com/learnn-com/learnn-tag',
  )
})

test('theme toggle switches theme and persists the choice', async ({ mount, page }) => {
  const component = await mount(<DocsApp />)
  const html = page.locator('html')
  await expect(html).not.toHaveClass(/dark/)
  await page.getByRole('button', { name: 'Toggle theme' }).locator('visible=true').click()
  await expect(html).toHaveClass(/dark/)
  expect(await page.evaluate(() => localStorage.getItem('theme'))).toBe('dark')
  await component.unmount()
  await mount(<DocsApp />)
  await expect(html).toHaveClass(/dark/)
})

test('default theme follows the system', async ({ mount, page }) => {
  await page.emulateMedia({ colorScheme: 'dark' })
  await mount(<DocsApp />)
  await expect(page.locator('html')).toHaveClass(/dark/)
})
