// The adopted validator resolves the main checkout from a linked worktree.
// Exercise the exact candidate files in an isolated non-Git project instead.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../../', import.meta.url))
const stage = mkdtempSync(join(tmpdir(), 'footag-pair-configs-'))
try {
  for (const path of ['.pair/adoption', '.pair/knowledge', '.claude/skills', 'pair.config.json']) {
    cpSync(join(root, path), join(stage, path), { recursive: true })
  }
  mkdirSync(join(stage, '.agents'))
  symlinkSync('../.claude/skills', join(stage, '.agents/skills'), 'dir')
  const validator = join(stage, '.claude/skills/pair-capability-workflow/scripts/workflow.mjs')
  function validate(workflow, engine, configuration) {
    return spawnSync(
      process.execPath,
      [
        validator,
        'validate',
        workflow,
        '--engine',
        engine,
        ...(configuration ? ['--config', configuration] : []),
      ],
      { cwd: stage, encoding: 'utf8' },
    )
  }
  function accepted(workflow, engine, configuration) {
    const result = validate(workflow, engine, configuration)
    assert.equal(result.status, 0, result.stderr || result.error?.message)
    return JSON.parse(result.stdout)
  }
  const settings = result =>
    result.steps.map(({ id, kind, settings }) => [id, kind, settings.model, settings.effort])
  for (const alias of ['judge', 'build']) {
    const config = join(stage, `invalid-${alias}.yaml`)
    writeFileSync(
      config,
      `version: 1\nname: invalid-${alias}\ndefaults: { engine: claude, model: claude-sonnet-5-6, effort: medium }\naliases:\n  ${alias}: { model: claude-opus-5-6, effort: high }\n`,
    )
    const result = validate('discovery', 'claude', config)
    assert.notEqual(result.status, 0, `unused discovery alias ${alias} must be refused`)
    assert.match(
      result.stderr,
      new RegExp(`aliases\\.${alias}: alias '${alias}' is not one the workflow declares`),
    )
  }
  const custom = join(stage, 'custom.yaml')
  writeFileSync(
    custom,
    `version: 1\nname: custom\ndefaults: { engine: claude, model: claude-sonnet-5-6, effort: medium }\nsteps:\n  refine/refine: { model: claude-opus-5-6, effort: high }\n  refine/tasks: { model: claude-sonnet-5-6, effort: low }\n`,
  )
  assert.deepEqual(settings(accepted('discovery', 'claude', custom)), [
    ['brainstorm', 'brainstorm', 'claude-sonnet-5-6', 'medium'],
    ['refine/refine', 'refine-story', 'claude-opus-5-6', 'high'],
    ['refine/tasks', 'plan-tasks', 'claude-sonnet-5-6', 'low'],
  ])
  assert.deepEqual(settings(accepted('discovery', 'claude')), [
    ['brainstorm', 'brainstorm', 'claude-sonnet-5-6', 'medium'],
    ['refine/refine', 'refine-story', 'claude-opus-5-6', 'medium'],
    ['refine/tasks', 'plan-tasks', 'claude-sonnet-5-6', 'medium'],
  ])
  assert.deepEqual(settings(accepted('discovery', 'codex', 'discovery-codex')), [
    ['brainstorm', 'brainstorm', 'gpt-6.1-terra', 'medium'],
    ['refine/refine', 'refine-story', 'gpt-6.1-sol', 'high'],
    ['refine/tasks', 'plan-tasks', 'gpt-6.1-terra', 'medium'],
  ])
  assert.deepEqual(
    settings(accepted('discovery', 'codex')).map(row => row.slice(2)),
    Array.from({ length: 3 }, () => ['gpt-6.3-astra', 'max']),
  )
  for (const workflow of ['refinement', 'full', 'delivery']) {
    for (const [engine, configuration] of [
      ['codex', 'codex-insane'],
      ['codex', 'economico-codex'],
      ['codex', 'codex-full'],
      ['claude', 'economico-claude'],
      ['claude', 'claude-full'],
    ])
      accepted(workflow, engine, configuration)
  }
  console.log('Pair configuration regression passed (21 offline validations)')
} finally {
  rmSync(stage, { recursive: true, force: true })
}
