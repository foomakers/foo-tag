import { expect } from 'vitest'

export const provisionalWords =
  /\b(?:preview|provisional|unverified|draft|in progress|not (?:yet )?verified|pending verification|still running|working on it)\b/i

// Match a complete service label. A keyword inside arbitrary prose is not a qualifier.
const label = new RegExp('^' + provisionalWords.source + '(?: output| result)?[.:]?$', 'i')

function isLabel(text: string) {
  const value = text.trim()
  const wrapped = /^\[(.+)\]$|^\((.+)\)$/.exec(value)
  return label.test(wrapped?.[1] ?? wrapped?.[2] ?? value)
}

export function isQualified(field: string, body: string) {
  if (!body) return false
  if (field.endsWith(body)) {
    const prefix = field.slice(0, -body.length)
    if (/(?:\n|: |\] )$/.test(prefix) && isLabel(prefix)) return true
  }
  if (!field.startsWith(body)) return false
  const suffix = field.slice(body.length)
  if (!/^(?:\n| [([]| [—–-] )/.test(suffix)) return false
  return isLabel(suffix.replace(/^ [—–-] /, ''))
}

export function expectProgressBody(field: string, body: string) {
  expect(field === body || isQualified(field, body), field).toBe(true)
}
