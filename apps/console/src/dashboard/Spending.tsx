import { Meter } from '@learnn/brand'
import { decimals, providerName, usd } from './format'
import type { Costs, Read } from './model'
import { Blank, Items, Section, unavailable } from './parts'

function Spend({ provider, usedUsd, capUsd }: Costs['providers'][number]) {
  const label = providerName(provider)
  if (capUsd !== undefined) {
    const valueText = `${decimals.format(usedUsd)} / ${usd(capUsd)}`
    return <Meter label={label} value={usedUsd} max={capUsd} valueText={valueText} />
  }
  return (
    <div className='flex justify-between gap-4 text-sm'>
      <span className='font-semibold'>{label}</span>
      <span>{usd(usedUsd)} · senza tetto</span>
    </div>
  )
}

function Providers({ costs }: { costs: Read<Costs> }) {
  if (!costs.available) return unavailable
  if (!costs.value.providers.length) return <Blank title='Nessuna spesa' />
  return (
    <Items>
      {costs.value.providers.map(p => (
        <Spend key={p.provider} {...p} />
      ))}
    </Items>
  )
}

export function Spending({ costs }: { costs: Read<Costs> }) {
  return (
    <Section title='Spesa per provider'>
      <Providers costs={costs} />
    </Section>
  )
}
