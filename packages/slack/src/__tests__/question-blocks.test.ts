import { describe, it, expect } from 'vitest'
import { parseQuestionAction, questionBlocks, resolvedBlocks } from '../publish/question-blocks.js'

describe('question blocks', () => {
  it('renders the prompt and one text button per option, binding the question id', () => {
    const blocks = questionBlocks(7, 'Which repo?', ['api', 'web'])
    expect(blocks[0]).toMatchObject({ type: 'section', text: { text: 'Which repo?' } })
    const actions = blocks[1] as { type: string; elements: Array<Record<string, unknown>> }
    expect(actions.type).toBe('actions')
    expect(actions.elements.map(e => e.value)).toEqual(['api', 'web'])
    expect(actions.elements.map(e => (e.text as { text: string }).text)).toEqual(['api', 'web'])
    expect(actions.elements.map(e => e.action_id)).toEqual(['question:7:0', 'question:7:1'])
  })

  it('parses the question id back from an action id', () => {
    expect(parseQuestionAction('question:7:1')).toBe(7)
    expect(parseQuestionAction('other:7:1')).toBeUndefined()
    expect(parseQuestionAction('question:x:1')).toBeUndefined()
  })

  it('renders the resolved state as text, without buttons', () => {
    const blocks = resolvedBlocks('Which repo?', 'web')
    expect(blocks.some(b => b.type === 'actions')).toBe(false)
    expect(JSON.stringify(blocks)).toContain('Answered: web')
  })
})
