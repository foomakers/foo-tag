import { expect, test } from '@playwright/experimental-ct-react'
import { Mermaid } from './mermaid'

test('renders the chart as an SVG', async ({ mount, page }) => {
  await mount(<Mermaid chart={'flowchart LR\n  a[Start] --> b[End]'} />)
  await expect(page.getByRole('img', { name: 'Diagram' }).locator('svg')).toBeVisible()
  await expect(page.locator('pre')).toHaveCount(0)
})

test('keeps the source <pre> when the chart is invalid', async ({ mount, page }) => {
  const errors: Error[] = []
  page.on('pageerror', (e) => errors.push(e))
  await mount(<Mermaid chart='not a valid chart %%%' />)
  await expect(page.locator('pre')).toHaveText('not a valid chart %%%')
  await page.waitForTimeout(500)
  expect(errors).toEqual([])
})
