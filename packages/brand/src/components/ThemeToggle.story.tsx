import { ThemeProvider } from 'next-themes'
import { ThemeToggle } from './ThemeToggle'

export function ThemeToggleLight() {
  return (
    <ThemeProvider attribute='class' defaultTheme='light' enableSystem={false}>
      <ThemeToggle />
    </ThemeProvider>
  )
}

export function ThemeToggleDark() {
  return (
    <ThemeProvider attribute='class' defaultTheme='dark' enableSystem={false}>
      <ThemeToggle />
    </ThemeProvider>
  )
}
