import { Logo } from '@learnn/brand'
import { ThemeToggle } from 'fumadocs-ui/components/layout/theme-toggle'
import type { DocsLayoutProps } from 'fumadocs-ui/layouts/docs'
import { LanguageSelector } from './language-selector'

export const GITHUB_URL = 'https://github.com/learnn-com/learnn-tag'

// fumadocs' built-in githubUrl/theme switch render unlabeled buttons (axe button-name).
// Same controls twice: mobile navbar (nav.children, md:hidden) and desktop sidebar banner under the logo (max-md:hidden).
const controls = (className: string) => (
  <div className={`flex items-center gap-1.5 text-sm md:gap-3 ${className}`}>
    <a
      href={GITHUB_URL}
      className='text-fd-muted-foreground hover:text-fd-foreground max-sm:hidden'>
      GitHub
    </a>
    <LanguageSelector />
    <ThemeToggle aria-label='Toggle theme' />
  </div>
)

export const docsLayoutOptions: Pick<DocsLayoutProps, 'nav' | 'sidebar' | 'disableThemeSwitch'> = {
  nav: {
    title: <Logo variant='navbar' className='h-auto max-md:max-w-[30vw]' />,
    url: '/',
    children: controls('ms-auto md:hidden'),
  },
  sidebar: { banner: controls('justify-between max-md:hidden') },
  disableThemeSwitch: true,
}
