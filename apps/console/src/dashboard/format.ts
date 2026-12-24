const timeZone = 'Europe/Rome'
export const time = new Intl.DateTimeFormat('it-IT', {
  timeZone,
  day: 'numeric',
  month: 'short',
  hour: '2-digit',
  minute: '2-digit',
})
export const monthName = new Intl.DateTimeFormat('it-IT', {
  timeZone,
  month: 'long',
  year: 'numeric',
})
export const decimals = new Intl.NumberFormat('it-IT', {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
  // it-IT would otherwise leave four-digit amounts ungrouped.
  useGrouping: true,
})
export const names = new Intl.ListFormat('it')

export const when = (iso: string) => time.format(new Date(iso))
export const usd = (amount: number) => `${decimals.format(amount)} USD`
export const capitalized = (text: string) => text.charAt(0).toUpperCase() + text.slice(1)

const PROVIDERS: Record<string, string> = {
  anthropic: 'Anthropic',
  openai: 'OpenAI',
  openrouter: 'OpenRouter',
}
export const providerName = (id: string) => PROVIDERS[id] ?? id
