import { Button, Callout, Card, GitHubIcon, Logo, ThemeToggle } from '../src'
import { LIGHT } from '../src/tokens/colors'

export function App() {
  return (
    <main className='mx-auto max-w-3xl space-y-8 p-8'>
      <ThemeToggle />
      <h1 className='text-3xl font-bold'>@learnn/brand</h1>
      <section className='flex flex-wrap items-center gap-6'>
        <Logo variant='favicon' size={16} />
        <Logo variant='favicon' />
        <Logo variant='navbar' />
        <Logo variant='full' />
      </section>
      <section className='flex flex-wrap gap-3'>
        <Button>Primary</Button>
        <Button variant='secondary'>Secondary</Button>
        <Button variant='ghost'>Ghost</Button>
        <Button variant='outline'>Outline</Button>
      </section>
      <section className='grid gap-4 sm:grid-cols-3'>
        <Card>Default</Card>
        <Card glass>Glass</Card>
        <Card variant='glow'>Glow</Card>
      </section>
      <section className='space-y-3'>
        <Callout title='Info'>Info callout</Callout>
        <Callout type='warning'>Warning callout</Callout>
        <Callout type='tip'>Tip callout</Callout>
      </section>
      <section className='flex flex-wrap gap-3 font-mono text-sm'>
        {Object.entries(LIGHT).map(([k, v]) => (
          <span key={k}>
            {k} {v}
          </span>
        ))}
        <GitHubIcon className='h-5 w-5' />
      </section>
    </main>
  )
}
