import { ThemeProvider } from 'next-themes'
import { App } from './App'

/** The real app in one theme; the visited URL is shown in the title for the test to read. */
export function ConsoleApp({ path, theme }: { path: string; theme: 'light' | 'dark' }) {
  return (
    <ThemeProvider attribute='class' forcedTheme={theme} enableSystem={false}>
      <App
        path={path}
        fetch={window.fetch.bind(window)}
        navigate={url => {
          document.title = url
        }}
      />
    </ThemeProvider>
  )
}
