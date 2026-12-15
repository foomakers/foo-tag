import { test, expect, type Mode } from '../../../playwright/a11y-fixture'
import { DARK, LIGHT } from '../../tokens/colors'
import { Logo } from './Logo'

const modes: [Mode, typeof LIGHT][] = [
  ['light', LIGHT],
  ['dark', DARK],
]

const rgb = (hex: string): string => {
  const n = parseInt(hex.slice(1), 16)
  return `rgb(${n >> 16}, ${(n >> 8) & 255}, ${n & 255})`
}

const luminance = (hex: string): number => {
  const n = parseInt(hex.slice(1), 16)
  const lin = (v: number): number => {
    const c = v / 255
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * lin(n >> 16) + 0.7152 * lin((n >> 8) & 255) + 0.0722 * lin(n & 255)
}

const contrast = (a: string, b: string): number => {
  const [la, lb] = [luminance(a), luminance(b)]
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05)
}

for (const [mode, palette] of modes) {
  test.describe(mode, () => {
    test('mark at 16px is one legible shape with >= 3:1 contrast', async ({ mount, setMode }) => {
      const component = await mount(
        <div style={{ background: 'var(--tag-bg)', padding: 8 }}>
          <Logo variant='favicon' size={16} />
        </div>,
      )
      await setMode(mode)
      const mark = component.locator('[data-logo-mark]')
      await expect(mark).toHaveCount(1)
      await expect(mark).toHaveCSS('fill', rgb(palette.primary))
      expect(contrast(palette.primary, palette.bg)).toBeGreaterThanOrEqual(3)
      const box = await mark.boundingBox()
      expect(box?.width).toBeGreaterThanOrEqual(6)
      expect(box?.height).toBeGreaterThanOrEqual(11)
      await expect(component.getByRole('img', { name: 'LearnnTag' })).toHaveAttribute(
        'height',
        '16',
      )
    })

    test('variants use brand tokens and pass axe', async ({ mount, setMode, checkA11y }) => {
      const component = await mount(
        <div style={{ background: 'var(--tag-bg)', padding: 16 }}>
          <Logo variant='favicon' />
          <Logo variant='navbar' />
          <Logo variant='full' />
        </div>,
      )
      await setMode(mode)
      await expect(component.locator('text').first()).toHaveCSS('fill', rgb(palette.text))
      await checkA11y()
    })
  })
}

test('hover rotates the mark when motion is allowed', async ({ mount, page }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  const component = await mount(<Logo variant='navbar' />)
  const mark = component.locator('[data-logo-mark]')
  await component.hover()
  await expect(mark).not.toHaveCSS('transform', 'none')
})

test('hover animation is off under prefers-reduced-motion', async ({ mount, page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  const component = await mount(<Logo variant='navbar' />)
  await component.hover()
  await expect(component.locator('[data-logo-mark]')).toHaveCSS('transform', 'none')
})
