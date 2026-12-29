import { expect, it } from 'vitest'
import { lockedFields } from '../environment.js'

it('Managed Agents fixes environment, model and effort; pi only the environment', () => {
  expect(lockedFields('managed-agents')).toEqual(['environmentId', 'model', 'effort'])
  expect(lockedFields('pi')).toEqual(['environmentId'])
  expect(lockedFields(undefined)).toEqual([])
})
