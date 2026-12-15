import '../global.css'
import { expect, test, type Mode } from '../../playwright/a11y-fixture'
import { CTA, GITHUB_URL, HOW, SECTIONS, SECURITY } from './constants'
import { LandingApp as App } from './landing-app.story'

test('renders the six sections in order', async ({ mount, page }) => {
  await mount(<App />)
  const ids = await page
    .locator('[data-section]')
    .evaluateAll(els => els.map(e => e.getAttribute('data-section')))
  expect(ids).toEqual(SECTIONS)
  expect(SECTIONS).toEqual(['hero', 'what', 'how-it-works', 'security', 'status', 'cta'])
})

test('hero: logo, claim, CTAs to the docs and GitHub', async ({ mount, page }) => {
  await mount(<App />)
  const hero = page.locator('[data-section="hero"]')
  await expect(hero.getByRole('img', { name: 'LearnnTag' })).toBeVisible()
  await expect(hero.getByRole('heading', { level: 1 })).toHaveText(
    'Refine work with your team, in a Slack thread.',
  )
  await expect(hero.getByRole('link', { name: 'Read the docs' })).toHaveAttribute(
    'href',
    '/docs/getting-started',
  )
  await expect(hero.getByRole('link', { name: 'GitHub' })).toHaveAttribute('href', GITHUB_URL)
})

test('how it works shows the steps and an example thread', async ({ mount, page }) => {
  await mount(<App />)
  const s = page.locator('[data-section="how-it-works"]')
  await expect(s.locator('ol > li h3')).toHaveText(HOW.steps.map(x => x.name))
  const thread = s.getByTestId('thread')
  await expect(thread.locator('li')).toHaveCount(HOW.thread.length)
  await expect(thread.locator('figcaption')).toHaveText(HOW.caption)
})

test('security links the security model; status is honest about the POC', async ({
  mount,
  page,
}) => {
  await mount(<App />)
  await expect(
    page.locator('[data-section="security"]').getByRole('link', { name: SECURITY.more }),
  ).toHaveAttribute('href', SECURITY.href)
  await expect(page.locator('[data-section="status"]')).toContainText('Proof of concept')
  await expect(page.locator('[data-section="status"]')).toContainText('Free')
})

test('the closing CTA links every entry point', async ({ mount, page }) => {
  await mount(<App />)
  const links = page.locator('[data-section="cta"] a')
  await expect(links).toHaveCount(CTA.links.length + 1)
  await expect(links.last()).toHaveAttribute('href', GITHUB_URL)
})

test('theme toggle is available', async ({ mount, page }) => {
  await mount(<App />)
  const toggle = page.getByRole('button', { name: /Switch to (dark|light) mode/ })
  await toggle.click()
  await expect(page.locator('html')).toHaveClass(/dark/)
})

const viewports = [
  { width: 375, height: 800 },
  { width: 1280, height: 800 },
]
for (const mode of ['light', 'dark'] as Mode[])
  for (const viewport of viewports)
    test(`${mode} ${viewport.width}px: no horizontal scroll, axe clean`, async ({
      mount,
      page,
      setMode,
      checkA11y,
    }) => {
      await page.setViewportSize(viewport)
      await mount(<App />)
      await setMode(mode)
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      )
      expect(overflow).toBeLessThanOrEqual(0)
      await checkA11y()
    })
