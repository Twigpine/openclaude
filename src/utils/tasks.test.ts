
import { describe, expect, test } from 'bun:test'
import { TaskSchema, TaskSubjectSchema } from './tasks.js'

describe('TaskSubjectSchema', () => {
  test('trims and collapses newline runs to single spaces', () => {
    expect(TaskSubjectSchema().parse('\n  Fix the   thing\n')).toBe(
      'Fix the thing',
    )
  })

  test('collapses internal whitespace runs to single spaces', () => {
    expect(TaskSubjectSchema().parse('a\tb\n\nc')).toBe('a b c')
  })

  test('leaves already-normalized subjects unchanged', () => {
    expect(TaskSubjectSchema().parse('Run tests')).toBe('Run tests')
  })

  test('rejects non-string subjects', () => {
    expect(() => TaskSubjectSchema().parse(42)).toThrow()
  })
})

describe('TaskSchema subject normalization', () => {
  test('normalizes subjects with embedded newlines on read', () => {
    const task = TaskSchema().parse({
      id: '1',
      subject: '\n◎ Marinating…\n',
      description: 'desc',
      status: 'pending',
      blocks: [],
      blockedBy: [],
    })
    expect(task.subject).toBe('◎ Marinating…')
  })

  test('keeps single-line subjects intact', () => {
    const task = TaskSchema().parse({
      id: '2',
      subject: '  Running checks  ',
      description: 'desc',
      status: 'in_progress',
      blocks: [],
      blockedBy: [],
    })
    expect(task.subject).toBe('Running checks')
  })
})
