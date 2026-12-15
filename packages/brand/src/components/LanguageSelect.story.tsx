import { useState } from 'react'
import { ThemeProvider } from 'next-themes'
import { LanguageSelect, type LanguageOption } from './LanguageSelect'

const options: readonly LanguageOption[] = [
  { code: 'en', flag: '🇬🇧', label: 'English' },
  { code: 'it', flag: '🇮🇹', label: 'Italiano' },
  { code: 'de', flag: '🇩🇪', label: 'Deutsch' },
  { code: 'es', flag: '🇪🇸', label: 'Español' },
  { code: 'fr', flag: '🇫🇷', label: 'Français' },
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
