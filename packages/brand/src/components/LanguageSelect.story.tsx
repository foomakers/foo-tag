import { useState } from 'react'
import { ThemeProvider } from 'next-themes'
import { LanguageSelect, type LanguageOption } from './LanguageSelect'

const options: readonly LanguageOption[] = [
  { code: 'en', flag: 'en', label: 'English' },
  { code: 'it', flag: 'it', label: 'Italiano' },
  { code: 'de', flag: 'de', label: 'Deutsch' },
  { code: 'es', flag: 'es', label: 'Español' },
  { code: 'fr', flag: 'fr', label: 'Français' },
]

function Story({ theme }: { theme: 'light' | 'dark' }) {
  const [value, setValue] = useState('en')
  return (
    <ThemeProvider attribute='class' defaultTheme={theme} enableSystem={false}>
      <LanguageSelect options={options} value={value} onChange={setValue} label='Language' />
    </ThemeProvider>
  )
}

export const LanguageSelectLight = () => <Story theme='light' />
export const LanguageSelectDark = () => <Story theme='dark' />
