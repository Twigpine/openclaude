



import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtemp, readFile, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { z } from 'zod/v4'
import { TaskCreateTool } from '../../tools/TaskCreateTool/TaskCreateTool.js'
import { TaskUpdateTool } from '../../tools/TaskUpdateTool/TaskUpdateTool.js'
import {
  getClaudeConfigHomeDirOverrideForTesting,
  setClaudeConfigHomeDirForTesting,
} from '../envUtils.js'
import {
  createTask,
  getTask,
  listTasks,
  updateTask,
  TaskSchema,
  normalizeTaskSubject,
} from '../tasks.js'
import { zodToJsonSchema } from '../zodToJsonSchema.js'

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
    // The schema itself must stay convertible to JSON Schema (no transform);
    // normalization happens at the store boundaries covered below.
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

// Storage-boundary coverage: the advertised schemas stay plain z.string(), so
// the normalization guarantee must come from createTask/updateTask/getTask.
// These tests run the real store against a temporary config home so every
// read and write path is exercised end-to-end.
describe('task store subject normalization', () => {
  const TASK_LIST_ID = 'subject-normalization-test'
  let tempConfigDir: string
  let previousConfigHomeOverride: string | undefined

  beforeAll(async () => {
    tempConfigDir = await mkdtemp(join(tmpdir(), 'openclaude-task-subjects-'))
    previousConfigHomeOverride = getClaudeConfigHomeDirOverrideForTesting()
    setClaudeConfigHomeDirForTesting(tempConfigDir)
  })

  afterAll(async () => {
    setClaudeConfigHomeDirForTesting(previousConfigHomeOverride)
    await rm(tempConfigDir, { recursive: true, force: true })
  })

  function makeTaskData(subject: string) {
    return {
      subject,
      description: 'desc\nwith\nnewlines',
      status: 'pending' as const,
      blocks: [],
      blockedBy: [],
    }
  }

  test('createTask normalizes the subject before writing', async () => {
    const id = await createTask(TASK_LIST_ID, makeTaskData('\n  Fix the   thing\n'))
    const stored = JSON.parse(
      await readFile(
        join(tempConfigDir, 'tasks', TASK_LIST_ID, `${id}.json`),
        'utf-8',
      ),
    )
    expect(stored.subject).toBe('Fix the thing')
    // Descriptions keep their newlines — only subjects are normalized.
    expect(stored.description).toBe('desc\nwith\nnewlines')
  })

  test('updateTask normalizes a new subject and preserves the description', async () => {
    const id = await createTask(TASK_LIST_ID, makeTaskData('Original subject'))
    const updated = await updateTask(TASK_LIST_ID, id, {
      subject: '\nUpdated\tsubject\n',
    })
    expect(updated?.subject).toBe('Updated subject')
    expect(updated?.description).toBe('desc\nwith\nnewlines')
  })

  test('updateTask without a subject keeps the stored subject untouched', async () => {
    const id = await createTask(TASK_LIST_ID, makeTaskData('Untouched subject'))
    const updated = await updateTask(TASK_LIST_ID, id, { status: 'in_progress' })
    expect(updated?.subject).toBe('Untouched subject')
    expect(updated?.status).toBe('in_progress')
  })

  test('getTask repairs subjects written directly to disk', async () => {
    const id = await createTask(TASK_LIST_ID, makeTaskData('Clean subject'))
    // Simulate a record written before the store-boundary fix landed.
    const taskPath = join(tempConfigDir, 'tasks', TASK_LIST_ID, `${id}.json`)
    const stored = JSON.parse(await readFile(taskPath, 'utf-8'))
    stored.subject = '\n◎ Legacy\nsubject\n'
    await writeFile(taskPath, JSON.stringify(stored, null, 2))

    const task = await getTask(TASK_LIST_ID, id)
    expect(task?.subject).toBe('◎ Legacy subject')
  })

  test('getTask repairs isolated whitespace the consecutive-space guard misses', async () => {
    // A single tab between single spaces does not match /\s\s/ — the read
    // repair must normalize unconditionally, not behind a whitespace guard.
    const id = await createTask(TASK_LIST_ID, makeTaskData('Clean subject'))
    const taskPath = join(tempConfigDir, 'tasks', TASK_LIST_ID, `${id}.json`)
    const stored = JSON.parse(await readFile(taskPath, 'utf-8'))
    stored.subject = 'Tab\there'
    await writeFile(taskPath, JSON.stringify(stored, null, 2))

    const task = await getTask(TASK_LIST_ID, id)
    expect(task?.subject).toBe('Tab here')
  })

  test('getTask read repair does not rewrite the stored JSON', async () => {
    const id = await createTask(TASK_LIST_ID, makeTaskData('Clean subject'))
    const taskPath = join(tempConfigDir, 'tasks', TASK_LIST_ID, `${id}.json`)
    const before = await readFile(taskPath, 'utf-8')

    const task = await getTask(TASK_LIST_ID, id)
    expect(task?.subject).toBe('Clean subject')

    // Reading must not mutate the file — repair happens in memory only.
    const after = await readFile(taskPath, 'utf-8')
    expect(after).toBe(before)
  })

  test('createTask and updateTask keep activeForm on a single line', async () => {
    const id = await createTask(TASK_LIST_ID, {
      ...makeTaskData('Fix the block'),
      activeForm: '\nFixing\tthe\nblock\n',
    })
    const taskPath = join(tempConfigDir, 'tasks', TASK_LIST_ID, `${id}.json`)
    const readStored = async () => JSON.parse(await readFile(taskPath, 'utf-8'))
    expect((await readStored()).activeForm).toBe('Fixing the block')

    await updateTask(TASK_LIST_ID, id, { activeForm: '\nTesting\nthe block' })
    expect((await readStored()).activeForm).toBe('Testing the block')

    await updateTask(TASK_LIST_ID, id, { status: 'in_progress' })
    expect((await readStored()).activeForm).toBe('Testing the block')
  })

  test('getTask repairs a stored activeForm and drops a blank one', async () => {
    const id = await createTask(TASK_LIST_ID, makeTaskData('Fix the block'))
    const taskPath = join(tempConfigDir, 'tasks', TASK_LIST_ID, `${id}.json`)
    const stored = JSON.parse(await readFile(taskPath, 'utf-8'))

    await writeFile(
      taskPath,
      JSON.stringify({ ...stored, activeForm: '\nFixing\nthe block\n' }),
    )
    expect((await getTask(TASK_LIST_ID, id))?.activeForm).toBe(
      'Fixing the block',
    )

    // The spinner falls back to the subject only when activeForm is missing.
    await writeFile(taskPath, JSON.stringify({ ...stored, activeForm: ' \n ' }))
    const task = await getTask(TASK_LIST_ID, id)
    expect(task?.subject).toBe('Fix the block')
    expect(task?.activeForm).toBeUndefined()
  })

  test('listTasks returns normalized subjects for every task', async () => {
    const listId = 'list-normalization-test'
    await createTask(listId, makeTaskData('\nFirst\ttask\n'))
    await createTask(listId, makeTaskData('Second task'))

    const tasks = await listTasks(listId)
    expect(tasks).toHaveLength(2)
    expect(
      tasks.every(
        t => t.subject === t.subject.trim().replace(/\s+/g, ' '),
      ),
    ).toBe(true)
    // Descriptions are untouched by normalization.
    expect(tasks.every(t => t.description === 'desc\nwith\nnewlines')).toBe(true)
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


