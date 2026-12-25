import { test, expect, type Mode } from '../../playwright/a11y-fixture'
import { DARK, LIGHT } from '../tokens/colors'
import { Button } from './Button'
import { Card } from './Card'
import { Callout } from './Callout'
import { Checkbox, Select, Switch, TextField } from './index'
import { OpenDialog } from './Dialog.story'
import { FormControls } from './FormControls.story'
import { Meter } from './Meter'
import { Stat } from './Stat'
import { ThemeToggleDark, ThemeToggleLight } from './ThemeToggle.story'
import { LanguageSelectDark, LanguageSelectLight } from './LanguageSelect.story'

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
    test('Button variants use brand tokens and pass axe', async ({
      mount,
      page,
      setMode,
      checkA11y,
    }) => {
      const component = await mount(
        <div style={{ background: 'var(--tag-bg)', padding: 16 }}>
          <Button>Primary</Button>
          <Button variant='secondary'>Secondary</Button>
          <Button variant='ghost'>Ghost</Button>
          <Button variant='outline'>Outline</Button>
        </div>,
      )
      await setMode(mode)
      const primary = component.getByRole('button', { name: 'Primary' })
      await expect(primary).toHaveCSS('background-color', rgb(palette.primary))
      await expect(primary).toHaveCSS('color', rgb(palette.primaryFg))
      const secondary = component.getByRole('button', { name: 'Secondary' })
      await expect(secondary).toHaveCSS('background-color', rgb(palette.secondary))
      await expect(page.locator('html')).toHaveClass(mode === 'dark' ? /dark/ : /^$/)
      await checkA11y()
    })

    test('Card variants use brand tokens and pass axe', async ({ mount, setMode, checkA11y }) => {
      const component = await mount(
        <div style={{ background: 'var(--tag-bg)', padding: 16 }}>
          <Card>Default</Card>
          <Card glass>Glass</Card>
          <Card variant='glow'>Glow</Card>
        </div>,
      )
      await setMode(mode)
      const card = component.getByText('Default')
      await expect(card).toHaveCSS('background-color', rgb(palette.bg))
      await expect(card).toHaveCSS('color', rgb(palette.text))
      await expect(card).toHaveCSS('border-top-color', rgb(palette.border))
      const glass = component.getByText('Glass')
      const bg = await glass.evaluate(e => getComputedStyle(e).backgroundColor)
      expect(bg).not.toBe(rgb(palette.bg))
      expect(bg).toMatch(/\/ 0?\.\d+\)|rgba\(.*, 0?\.\d+\)/)
      await checkA11y()
    })

    test('form controls use brand tokens and pass axe', async ({ mount, setMode, checkA11y }) => {
      const component = await mount(
        <div style={{ background: 'var(--tag-bg)', padding: 16 }}>
          <TextField label='Name' value='a' onChange={() => {}} hint='A hint' />
          <TextField label='Key' value='b' onChange={() => {}} error='Refused' />
          <Checkbox label='Checked' checked onChange={() => {}} />
          <Checkbox label='Unchecked' checked={false} onChange={() => {}} error='Needed' />
          <Switch label='On' checked onChange={() => {}} />
          <Switch label='Off' checked={false} onChange={() => {}} />
        </div>,
      )
      await setMode(mode)
      const name = component.getByLabel('Name')
      await expect(name).toHaveCSS('background-color', rgb(palette.bg))
      await expect(name).toHaveCSS('border-top-color', rgb(palette.muted))
      await expect(component.getByLabel('Key')).toHaveCSS('border-top-color', rgb(palette.primary))
      await expect(component.getByLabel('Checked', { exact: true })).toHaveCSS(
        'accent-color',
        rgb(palette.primary),
      )
      const on = component.getByRole('switch', { name: 'On' })
      await expect(on).toHaveCSS('background-color', rgb(palette.primary))
      await on.focus()
      await expect(on).not.toHaveCSS('box-shadow', 'none')
      await checkA11y()
    })

    test('Dialog is modal, closes with Escape and passes axe', async ({
      mount,
      page,
      setMode,
      checkA11y,
    }) => {
      await mount(<OpenDialog />)
      await setMode(mode)
      await page.getByRole('button', { name: 'Open' }).click()
      const dialog = page.getByRole('dialog', { name: 'Edit' })
      await expect(dialog).toHaveCSS('background-color', rgb(palette.bg))
      await expect(dialog.getByLabel('Name')).toBeVisible()
      await checkA11y()
      await page.keyboard.press('Escape')
      await expect(dialog).toBeHidden()
      await expect(page.getByRole('button', { name: 'Open' })).toBeFocused()
    })

    test('Callout types use brand tokens and pass axe', async ({ mount, setMode, checkA11y }) => {
      const component = await mount(
        <div style={{ background: 'var(--tag-bg)', padding: 16 }}>
          <Callout title='Info'>info body</Callout>
          <Callout type='warning'>warning body</Callout>
          <Callout type='tip'>tip body</Callout>
        </div>,
      )
      await setMode(mode)
      await expect(component.getByText('info body').locator('..')).toHaveCSS(
        'border-left-color',
        rgb(palette.secondary),
      )
      await expect(component.getByText('warning body').locator('..')).toHaveCSS(
        'border-left-color',
        rgb(palette.primary),
      )
      await checkA11y()
    })

    test('Select and Checkbox use brand tokens, show focus and pass axe', async ({
      mount,
      page,
      setMode,
      checkA11y,
    }) => {
      const options = [{ value: 'a', label: 'Alpha' }]
      const component = await mount(
        <div style={{ background: 'var(--tag-bg)', padding: 16 }}>
          <Select label='Role' options={options} value='a' onChange={() => {}} />
          <Select label='Locked' options={options} value='a' onChange={() => {}} disabled />
          <Checkbox label='Linear' checked onChange={() => {}} />
          <Checkbox label='GitHub' checked={false} onChange={() => {}} disabled />
        </div>,
      )
      await setMode(mode)
      const box = component.getByRole('checkbox', { name: 'Linear' })
      await expect(box).toHaveCSS('accent-color', rgb(palette.primary))
      await expect(component.getByText('Linear')).toHaveCSS('color', rgb(palette.text))
      await page.keyboard.press('Tab')
      await expect(component.getByRole('combobox', { name: 'Role' })).toBeFocused()
      await page.keyboard.press('Tab')
      await expect(box).toBeFocused()
      await expect(box).not.toHaveCSS('box-shadow', 'none')
      await checkA11y()
    })

    test('TextField uses brand tokens, shows focus and passes axe', async ({
      mount,
      page,
      setMode,
      checkA11y,
    }) => {
      const component = await mount(
        <div style={{ background: 'var(--tag-bg)', padding: 16 }}>
          <TextField label='Name' value='Web' onChange={() => {}} />
          <TextField label='Script' value='pnpm install' onChange={() => {}} multiline />
          <TextField label='Refused' value='x' onChange={() => {}} invalid />
          <TextField label='Locked' value='x' onChange={() => {}} disabled />
        </div>,
      )
      await setMode(mode)
      for (const name of ['Name', 'Script']) {
        const box = component.getByRole('textbox', { name })
        await expect(box).toHaveCSS('color', rgb(palette.text))
        await expect(box).toHaveCSS('background-color', rgb(palette.bg))
        await page.keyboard.press('Tab')
        await expect(box).toBeFocused()
        await expect(box).not.toHaveCSS('box-shadow', 'none')
      }
      await expect(component.getByRole('textbox', { name: 'Refused' })).toHaveCSS(
        'border-top-color',
        rgb(palette.primary),
      )
      await checkA11y()
    })

    test('Stat and Meter use brand tokens and pass axe', async ({ mount, setMode, checkA11y }) => {
      const component = await mount(
        <div style={{ background: 'var(--tag-bg)', padding: 16 }}>
          <dl>
            <Stat label='Threads' value='3' detail='Whole organization' />
          </dl>
          <Meter label='Anthropic' value={75} max={150} valueText='75 / 150 USD' />
        </div>,
      )
      await setMode(mode)
      await expect(component.getByText('Threads')).toHaveCSS('color', rgb(palette.muted))
      const track = component.getByRole('meter', { name: 'Anthropic' })
      const bar = track.locator('> *')
      await expect(bar).toHaveCSS('background-color', rgb(palette.primary))
      const [whole, part] = [await track.boundingBox(), await bar.boundingBox()]
      expect((part?.width ?? 0) / (whole?.width ?? 1)).toBeCloseTo(0.5, 1)
      await checkA11y()
    })
  })
}

// ThemeToggle uses `fixed` positioning: query through `page`, not the mounted component.
test('ThemeToggle switches light to dark with brand tokens, axe clean', async ({
  mount,
  page,
  checkA11y,
}) => {
  await mount(<ThemeToggleLight />)
  const btn = page.getByRole('button', { name: /Switch to/ })
  await expect(btn).toHaveAttribute('aria-label', 'Switch to dark mode')
  await expect(btn).toHaveCSS('color', rgb(LIGHT.text))
  await checkA11y()
  await btn.click()
  await expect(btn).toHaveAttribute('aria-label', 'Switch to light mode')
  await expect(page.locator('html')).toHaveClass(/dark/)
  await expect(btn).toHaveCSS('color', rgb(DARK.text))
  await checkA11y()
})

for (const mode of ['light', 'dark'] as const) {
  test(`LanguageSelect ${mode}: menu, flags, keyboard, axe`, async ({ mount, page, checkA11y }) => {
    await mount(mode === 'light' ? <LanguageSelectLight /> : <LanguageSelectDark />)
    const trigger = page.getByLabel('Language: English')
    await page.keyboard.press('Tab')
    await expect(trigger).toBeFocused()
    await expect(trigger).not.toHaveCSS('outline-style', 'none')
    await page.keyboard.press('Enter')
    const items = page.getByRole('button').filter({ hasText: /\w/ })
    await expect(items).toHaveText(['English', 'Italiano', 'Deutsch', 'Español', 'Français'])
    await expect(page.locator('[data-language-flag]')).toHaveCount(5)
    await expect(page.getByRole('button', { name: 'English', exact: true })).toHaveAttribute(
      'aria-current',
      'true',
    )
    await checkA11y()
    await page.keyboard.press('Escape')
    await expect(items.first()).toBeHidden()
    await expect(trigger).toBeFocused()
    await trigger.click()
    await page.getByRole('button', { name: 'Italiano' }).click()
    await expect(page.getByLabel('Language: Italiano')).toBeVisible()
  })
}

for (const mode of ['light', 'dark'] as const) {
  test(`Select and Checkbox ${mode}: keyboard, visible focus, axe`, async ({
    mount,
    page,
    setMode,
    checkA11y,
  }) => {
    await mount(<FormControls />)
    await setMode(mode)
    const select = page.getByRole('combobox', { name: 'Model', exact: true })
    const unfocused = await select.evaluate(e => getComputedStyle(e).boxShadow)
    await page.keyboard.press('Tab')
    await expect(select).toBeFocused()
    await expect(select).not.toHaveCSS('box-shadow', unfocused)
    await page.keyboard.press('b')
    await expect(select).toHaveValue('b')
    const box = page.getByRole('checkbox', { name: 'Linear' })
    await page.keyboard.press('Tab')
    await page.keyboard.press('Tab')
    await expect(box).toBeFocused()
    await expect(box).not.toHaveCSS('box-shadow', 'none')
    await page.keyboard.press('Space')
    await expect(box).toBeChecked()
    await checkA11y()
  })
}

test('ThemeToggle starts in dark mode', async ({ mount, page }) => {
  await mount(<ThemeToggleDark />)
  await expect(page.getByRole('button', { name: 'Switch to light mode' })).toBeVisible()
})

test('reduced motion disables the glow transition', async ({ mount, page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  const component = await mount(<Card variant='glow'>Glow</Card>)
  await expect(component).toHaveCSS('transition-duration', '0s')
})
