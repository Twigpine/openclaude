

import { describe, expect, test } from 'bun:test'
import { z } from 'zod/v4'
import { TaskCreateTool } from '../tools/TaskCreateTool/TaskCreateTool.js'
import { TaskUpdateTool } from '../tools/TaskUpdateTool/TaskUpdateTool.js'
import { TaskSchema, normalizeTaskSubject } from './tasks.js'
import { zodToJsonSchema } from './zodToJsonSchema.js'

describe('normalizeTaskSubject', () => {
  test('trims and collapses newline runs to single spaces', () => {
    expect(normalizeTaskSubject('\n  Fix the   thing\n')).toBe(
      'Fix the thing',
    )
  })

  test('collapses internal whitespace runs to single spaces', () => {
    expect(normalizeTaskSubject('a\tb\n\nc')).toBe('a b c')
  })

  test('leaves already-normalized subjects unchanged', () => {
    expect(normalizeTaskSubject('Run tests')).toBe('Run tests')
  })
})

describe('TaskSchema subject normalization', () => {
  test('parses subjects with embedded newlines without normalizing', () => {
    const task = TaskSchema().parse({
      id: '1',
      subject: '\n◎ Marinating…\n',
      description: 'desc',
      status: 'pending',
      blocks: [],
      blockedBy: [],
    })
    // getTask repairs subjects on read via normalizeTaskSubject; the schema
    // itself must stay convertible to JSON Schema (no transform).
    expect(task.subject).toBe('\n◎ Marinating…\n')
    expect(normalizeTaskSubject(task.subject)).toBe('◎ Marinating…')
  })

  test('keeps single-line subjects intact', () => {
    const task = TaskSchema().parse({
      id: '2',
      subject: 'Running checks',
      description: 'desc',
      status: 'in_progress',
      blocks: [],
      blockedBy: [],
    })
    expect(task.subject).toBe('Running checks')
  })
})

describe('task tool subject schemas stay JSON Schema convertible', () => {
  test('TaskCreateTool input schema converts to JSON Schema', () => {
    const schema = zodToJsonSchema(TaskCreateTool.inputSchema)
    const subject = (schema.properties ?? {})['subject']
    expect(subject).toBeDefined()
    expect(subject.type).toBe('string')
  })

  test('TaskCreateTool output schema converts to JSON Schema', () => {
    const schema = zodToJsonSchema(TaskCreateTool.outputSchema) as {
      properties?: Record<string, {
        properties?: Record<string, { type?: string }>
      }>
    }
    const subject = schema.properties?.task?.properties?.subject
    expect(subject).toBeDefined()
    expect(subject?.type).toBe('string')
  })

  test('TaskUpdateTool input schema converts to JSON Schema', () => {
    const schema = zodToJsonSchema(TaskUpdateTool.inputSchema)
    const subject = (schema.properties ?? {})['subject']
    expect(subject).toBeDefined()
    expect(subject.type).toBe('string')
  })

  test('transform schemas fail conversion (regression guard)', () => {
    // A schema with a transform throws in zodToJsonSchema — the subject
    // schemas must stay plain z.string() so toolToAPISchema keeps working.
    expect(() =>
      zodToJsonSchema(
        // Minimal transform schema mirroring the rejected TaskSubjectSchema
        z
          .string()
          .transform(v => v.trim()),
      ),
    ).toThrow()
  })
})

