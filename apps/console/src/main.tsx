import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { ThemeProvider } from 'next-themes'
import { App } from './App'
import './index.css'

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ThemeProvider attribute='class' defaultTheme='system'>
      <App
        path={location.pathname + location.search + location.hash}
        fetch={window.fetch.bind(window)}
        navigate={url => location.replace(url)}
      />
    </ThemeProvider>
  </StrictMode>,
)
