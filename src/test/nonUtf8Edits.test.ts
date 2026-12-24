import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtemp, readFile, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { getEmptyToolPermissionContext, type ToolUseContext } from '../Tool.js'
import { BashTool } from '../tools/BashTool/BashTool.js'
import { FileEditTool } from '../tools/FileEditTool/FileEditTool.js'
import { NotebookEditTool } from '../tools/NotebookEditTool/NotebookEditTool.js'
import type { AssistantMessage } from '../types/message.js'
import { getFileModificationTime } from '../utils/file.js'
import { readFileSyncWithMetadata } from '../utils/fileRead.js'
import { createFileStateCacheWithSizeLimit } from '../utils/fileStateCache.js'

// Tools that read a file as text and write it back must not touch a file whose
// bytes the text cannot represent: each undecodable byte would be saved as
// U+FFFD (#2724).

const CSV = 'Name;Stadt;Rabatt\nMüller;Köln;5\nJäger;Münster;10\n'
const parentMessage = { uuid: 'parent' } as unknown as AssistantMessage
const allow = async () => ({ behavior: 'allow' as const, updatedInput: {} })

let dir: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'non-utf8-edit-'))
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

/** Creates a file and a context in which the model has already read it. */
async function readFileFixture(name: string, bytes: Buffer) {
  const path = join(dir, name)
  await writeFile(path, bytes)
  const readFileState = createFileStateCacheWithSizeLimit(10)
  readFileState.set(path, {
    content: readFileSyncWithMetadata(path).content,
    timestamp: getFileModificationTime(path),
    offset: undefined,
    limit: undefined,
  })
  const context = {
    readFileState,
    updateFileHistoryState: () => {},
    getAppState: () => ({
      toolPermissionContext: getEmptyToolPermissionContext(),
    }),
  } as unknown as ToolUseContext
  return { path, context }
}

const edit = (path: string) => ({
  file_path: path,
  old_string: 'ln;5',
  new_string: 'ln;8',
  replace_all: false,
})

describe('Edit', () => {
  test.each([
    ['Latin-1', Buffer.from(CSV, 'latin1')],
    ['Latin-1 after the first 4 KB', Buffer.from('a\n'.repeat(4096) + CSV, 'latin1')],
    ['UTF-8 with one invalid byte', Buffer.concat([Buffer.from(CSV), Buffer.from([0xff])])],
    ['UTF-16LE with a dangling byte', Buffer.concat([Buffer.from(`﻿${CSV}`, 'utf16le'), Buffer.from([0x41])])],
  ])('refuses a file it cannot write back unchanged: %s', async (_, bytes) => {
    const { path, context } = await readFileFixture('kunden.txt', bytes)

    const validation = await FileEditTool.validateInput!(edit(path), context)
    expect(validation).toMatchObject({ result: false, errorCode: 11 })
    // call() has to refuse on its own: the file can change after validation.
    await expect(
      FileEditTool.call(edit(path), context, allow, parentMessage),
    ).rejects.toThrow('no changes were made')

    expect(await readFile(path)).toEqual(bytes)
  })

  test.each([
    ['UTF-8', CSV, 'utf8'],
    ['UTF-8 with BOM', `﻿${CSV}`, 'utf8'],
    ['UTF-8 that really contains U+FFFD', `${CSV}�\n`, 'utf8'],
    ['UTF-16LE', `﻿${CSV}`, 'utf16le'],
    ['CRLF line endings', CSV.replaceAll('\n', '\r\n'), 'utf8'],
  ] as const)('still edits %s and keeps every other byte', async (_, text, encoding) => {
    const { path, context } = await readFileFixture('kunden.txt', Buffer.from(text, encoding))

    expect(await FileEditTool.validateInput!(edit(path), context)).toMatchObject({ result: true })
    await FileEditTool.call(edit(path), context, allow, parentMessage)

    expect(await readFile(path)).toEqual(
      Buffer.from(text.replace('ln;5', 'ln;8'), encoding),
    )
  })
})

test('NotebookEdit refuses a notebook that is not valid UTF-8', async () => {
  const cell = (id: string, source: string) => ({
    cell_type: 'code', id, source, metadata: {}, execution_count: null, outputs: [],
  })
  const bytes = Buffer.from(
    JSON.stringify({
      nbformat: 4, nbformat_minor: 5, metadata: {},
      cells: [cell('a', 'x = 5'), cell('b', '# Köln')],
    }),
    'latin1',
  )
  const { path, context } = await readFileFixture('kunden.ipynb', bytes)
  const input = { notebook_path: path, cell_id: 'a', new_source: 'x = 8' }

  expect(await NotebookEditTool.validateInput!(input, context)).toMatchObject({
    result: false,
    errorCode: 11,
  })
  const { data } = await NotebookEditTool.call(input, context, allow, parentMessage)

  expect(data.error).toContain('no changes were made')
  expect(await readFile(path)).toEqual(bytes)
})

test('an approved sed edit refuses a file that is not valid UTF-8', async () => {
  const bytes = Buffer.from(CSV, 'latin1')
  const { path, context } = await readFileFixture('kunden.txt', bytes)
  const originalContent = context.readFileState.get(path)!.content
  const simulatedEdit = {
    filePath: path,
    originalContent,
    newContent: originalContent.replace('ln;5', 'ln;8'),
  }

  await expect(
    BashTool.call(
      {
        command: `sed -i 's/ln;5/ln;8/' ${path}`,
        _simulatedSedEdit: simulatedEdit,
      },
      context,
      allow,
      parentMessage,
    ),
  ).rejects.toThrow('no changes were made')

  expect(await readFile(path)).toEqual(bytes)
})
