import { RootProvider } from 'fumadocs-ui/provider'
import Landing from './page'

/** Landing inside the root provider (theme context), for component tests. */
export function LandingApp() {
  return (
    <RootProvider search={{ enabled: false }}>
      <Landing />
    </RootProvider>
  )
}
