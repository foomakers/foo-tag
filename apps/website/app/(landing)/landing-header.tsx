import { GitHubIcon, ThemeToggle } from '@learnn/brand'
import { LanguageSelector } from '@/lib/language-selector'
import { GITHUB_URL } from './constants'

export function LandingHeader() {
  return (
    <header className='flex justify-end gap-2 pr-16 pt-4'>
      <LanguageSelector />
      <a
        href={GITHUB_URL}
        aria-label='GitHub'
        className='inline-flex h-10 w-10 items-center justify-center rounded-xl border border-tag-border bg-tag-bg text-tag-text hover:bg-tag-border'>
        <GitHubIcon className='h-5 w-5' />
      </a>
      <ThemeToggle />
    </header>
  )
}
