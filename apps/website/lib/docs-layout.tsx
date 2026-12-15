import { Logo } from '@learnn/brand'
import { ThemeToggle } from 'fumadocs-ui/components/layout/theme-toggle'
import type { DocsLayoutProps } from 'fumadocs-ui/layouts/docs'
import { LanguageSelector } from './language-selector'

export const GITHUB_URL = 'https://github.com/learnn-com/learnn-tag'

// Controls live in nav.children: fumadocs' built-in githubUrl/theme switch render unlabeled buttons (axe button-name).
export const docsLayoutOptions: Pick<DocsLayoutProps, 'nav' | 'disableThemeSwitch'> = {
  nav: {
    title: <Logo variant='navbar' className='h-auto max-md:max-w-[30vw]' />,
    url: '/',
    children: (
      <div className='ms-auto flex items-center gap-1.5 text-sm md:gap-3'>
        <a
          href={GITHUB_URL}
          className='text-fd-muted-foreground hover:text-fd-foreground max-sm:hidden'>
          GitHub
        </a>
        <LanguageSelector />
        <ThemeToggle aria-label='Toggle theme' />
      </div>
    ),
  },
  disableThemeSwitch: true,
}
