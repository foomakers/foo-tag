import { Button, Card, Logo } from '@learnn/brand'
import { CTA, CTAS, HERO, HOW, SECURITY, STATUS, WHAT } from './constants'

const SECTION = 'mx-auto w-full max-w-5xl px-6 py-12 md:py-16'
const H2 = 'text-2xl font-bold md:text-3xl'

export function Hero() {
  return (
    <section
      data-section='hero'
      className='mx-auto flex w-full max-w-5xl flex-col items-center gap-6 px-6 py-16 text-center md:py-24'>
      <Logo variant='full' size={64} className='max-w-full' />
      <h1 className='text-4xl font-extrabold md:text-6xl'>{HERO.claim}</h1>
      <p className='max-w-2xl text-lg text-tag-muted'>{HERO.sub}</p>
      <div className='flex flex-wrap justify-center gap-3'>
        <Button as='a' href={CTAS.start}>
          {HERO.start}
        </Button>
        <Button as='a' variant='outline' href={CTAS.github}>
          {HERO.github}
        </Button>
      </div>
    </section>
  )
}

function Points({ items }: { items: readonly { title: string; body: string }[] }) {
  return (
    <div className='mt-8 grid gap-4 md:grid-cols-3'>
      {items.map(p => (
        <Card key={p.title}>
          <h3 className='font-semibold'>{p.title}</h3>
          <p className='mt-2 text-sm text-tag-muted'>{p.body}</p>
        </Card>
      ))}
    </div>
  )
}

export function What() {
  return (
    <section data-section='what' className={SECTION}>
      <h2 className={H2}>{WHAT.title}</h2>
      <Points items={WHAT.points} />
    </section>
  )
}

export function Security() {
  return (
    <section data-section='security' className={SECTION}>
      <h2 className={H2}>{SECURITY.title}</h2>
      <ul className='mt-8 grid gap-4 sm:grid-cols-2'>
        {SECURITY.points.map(p => (
          <li key={p.title} className='rounded-2xl border border-tag-border p-5'>
            <h3 className='font-semibold text-tag-secondary'>{p.title}</h3>
            <p className='mt-2 text-sm text-tag-muted'>{p.body}</p>
          </li>
        ))}
      </ul>
      <a href={SECURITY.href} className='mt-6 inline-block font-medium text-tag-primary underline'>
        {SECURITY.more}
      </a>
    </section>
  )
}

export function Status() {
  return (
    <section data-section='status' className={SECTION}>
      <h2 className={H2}>{STATUS.title}</h2>
      <Points items={STATUS.items} />
      <a href={STATUS.href} className='mt-6 inline-block font-medium text-tag-primary underline'>
        {STATUS.more}
      </a>
    </section>
  )
}

export function Cta() {
  return (
    <section
      data-section='cta'
      className='mx-auto w-full max-w-3xl px-6 py-12 text-center md:py-16'>
      <h2 className={H2}>{CTA.title}</h2>
      <p className='mt-3 text-tag-muted'>{CTA.body}</p>
      <div className='mt-6 flex flex-wrap justify-center gap-3'>
        {CTA.links.map((l, i) => (
          <Button key={l.href} as='a' variant={i === 0 ? 'primary' : 'outline'} href={l.href}>
            {l.label}
          </Button>
        ))}
        <Button as='a' variant='ghost' href={CTAS.github}>
          {CTA.github}
        </Button>
      </div>
    </section>
  )
}

export function HowItWorks() {
  return (
    <section data-section='how-it-works' className={SECTION}>
      <h2 className={H2}>{HOW.title}</h2>
      <div className='mt-8 grid gap-6 md:grid-cols-2'>
        <ol className='space-y-3'>
          {HOW.steps.map((s, i) => (
            <li key={s.name} className='flex gap-3'>
              <span className='font-mono text-sm text-tag-muted'>{i + 1}</span>
              <div>
                <h3 className='font-semibold text-tag-primary'>{s.name}</h3>
                <p className='text-sm text-tag-muted'>{s.body}</p>
              </div>
            </li>
          ))}
        </ol>
        <Thread />
      </div>
    </section>
  )
}

function Thread() {
  return (
    <figure data-testid='thread' className='rounded-2xl border border-tag-border p-5'>
      <ul className='space-y-3'>
        {HOW.thread.map(m => (
          <li
            key={m.text}
            className={m.who === 'LearnnTag' ? 'border-l-4 border-tag-primary pl-3' : 'pl-4'}>
            <p className='text-sm font-semibold'>{m.who}</p>
            <p className='text-sm text-tag-muted'>{m.text}</p>
          </li>
        ))}
      </ul>
      <figcaption className='mt-4 text-xs text-tag-muted'>{HOW.caption}</figcaption>
    </figure>
  )
}
