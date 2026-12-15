import { expect, it } from 'vitest'
import { landingCopy } from './landing-copy'
import { interfaceCopy, languageNames, localizedLanguages } from './locales'

it('every localized language has every UI string, non-empty, same keys as Italian', () => {
  expect(Object.keys(interfaceCopy).sort()).toEqual([...localizedLanguages].sort())
  expect(Object.keys(languageNames).sort()).toEqual(['en', ...localizedLanguages].sort())
  const keys = Object.keys(interfaceCopy.it).sort()
  for (const language of localizedLanguages) {
    expect(Object.keys(interfaceCopy[language]).sort(), language).toEqual(keys)
    for (const value of Object.values(interfaceCopy[language])) expect(value, language).toBeTruthy()
    const copy = landingCopy[language]
    for (const value of [
      copy.title,
      copy.description,
      copy.start,
      copy.docs,
      copy.slack,
      copy.security,
      copy.run,
    ])
      expect(value, language).toBeTruthy()
    expect(copy.sections, language).toHaveLength(landingCopy.it.sections.length)
  }
})
