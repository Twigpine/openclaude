import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { NotebookContent } from '../../../types/notebook.js'
import { createFileStateCacheWithSizeLimit } from '../../../utils/fileStateCache.js'
import { NotebookEditTool } from '../NotebookEditTool.js'

type Input = Parameters<typeof NotebookEditTool.call>[0]

let dir: string
let path: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'openclaude-notebook-'))
  path = join(dir, 'demo.ipynb')
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

function writeNotebook(minor: 4 | 5): void {
  const id = (value: string) => (minor === 5 ? { id: value } : {})
  writeFileSync(
    path,
    JSON.stringify({
      cells: [
        {
          cell_type: 'code',
          ...id('code-id'),
          metadata: {},
          source: 'print(1)',
          execution_count: 3,
          outputs: [{ output_type: 'stream', name: 'stdout', text: '1\n' }],
        },
        {
          cell_type: 'markdown',
          ...id('text-id'),
          metadata: {},
          source: '![a](attachment:a.png)',
          attachments: { 'a.png': { 'image/png': 'AAAA' } },
        },
      ],
      metadata: {},
      nbformat: 4,
      nbformat_minor: minor,
    }),
  )
}

async function edit(input: Omit<Input, 'notebook_path'>) {
  const { data } = await NotebookEditTool.call(
    { notebook_path: path, ...input },
    {
      readFileState: createFileStateCacheWithSizeLimit(10),
      updateFileHistoryState: () => {},
    } as unknown as Parameters<typeof NotebookEditTool.call>[1],
    undefined as never,
    { uuid: 'test' } as never,
  )
  expect(data.error).toBe('')
  return {
    message: NotebookEditTool.mapToolResultToToolResultBlockParam(data, 'id')
      .content,
    cells: (JSON.parse(readFileSync(path, 'utf8')) as NotebookContent).cells,
  }
}

describe('changing the type of a cell', () => {
  test('code to markdown removes the fields only code cells may have', async () => {
    writeNotebook(5)
    const { cells } = await edit({
      cell_id: 'code-id',
      cell_type: 'markdown',
      new_source: '# Title',
    })
    expect(cells[0]).toEqual({
      cell_type: 'markdown',
      id: 'code-id',
      metadata: {},
      source: '# Title',
    })
  })

  test('markdown to code adds the required fields and drops attachments', async () => {
    writeNotebook(5)
    const { cells } = await edit({
      cell_id: 'text-id',
      cell_type: 'code',
      new_source: 'print(2)',
    })
    expect(cells[1]).toEqual({
      cell_type: 'code',
      id: 'text-id',
      metadata: {},
      source: 'print(2)',
      execution_count: null,
      outputs: [],
    })
  })

  test('markdown that stays markdown keeps its attachments', async () => {
    writeNotebook(5)
    const { cells } = await edit({ cell_id: 'text-id', new_source: 'text' })
    expect(cells[1]).toEqual({
      cell_type: 'markdown',
      id: 'text-id',
      metadata: {},
      source: 'text',
      attachments: { 'a.png': { 'image/png': 'AAAA' } },
    })
  })
})

describe('cell named in the result when the notebook has no cell ids', () => {
  test('replace', async () => {
    writeNotebook(4)
    const { message, cells } = await edit({ cell_id: 'cell-1', new_source: 'text' })
    expect(cells[1]?.source).toBe('text')
    expect(message).toContain('cell-1')
  })

  test('delete', async () => {
    writeNotebook(4)
    const { message, cells } = await edit({
      cell_id: 'cell-1',
      new_source: '',
      edit_mode: 'delete',
    })
    expect(cells).toHaveLength(1)
    expect(cells[0]?.cell_type).toBe('code')
    expect(message).toContain('cell-1')
  })

  test('insert names the position of the new cell and stores no id', async () => {
    writeNotebook(4)
    const { message, cells } = await edit({
      cell_id: 'cell-0',
      cell_type: 'markdown',
      new_source: 'new',
      edit_mode: 'insert',
    })
    expect(message).toContain('cell-1')
    expect(cells[1]).toEqual({
      cell_type: 'markdown',
      metadata: {},
      source: 'new',
    })
  })
})
