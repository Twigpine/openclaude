import { expect, test } from 'bun:test'
import {
  CellWidth,
  CharPool,
  cellAtIndex,
  createScreen,
  HyperlinkPool,
  setCellAt,
  StylePool,
} from '../screen.js'
import { scanPositions } from '../render-to-screen.js'
import { applySearchHighlight } from '../searchHighlight.js'
import { buildSearchRowText } from '../searchRowText.js'

test('search highlighting maps lowercased expansions and wide cells consistently', () => {
  const stylePool = new StylePool()
  const screen = createScreen(
    5,
    1,
    stylePool,
    new CharPool(),
    new HyperlinkPool(),
  )
  const setCell = (x: number, char: string, width = CellWidth.Narrow) => {
    setCellAt(screen, x, 0, {
      char,
      styleId: stylePool.none,
      width,
      hyperlink: undefined,
    })
  }

  setCell(0, 'a')
  setCell(1, '漢', CellWidth.Wide)
  setCell(2, '', CellWidth.SpacerTail)
  setCell(3, 'İ')
  setCell(4, 'x')
  screen.noSelect[4] = 1

  expect(buildSearchRowText(screen, 0)).toEqual({
    text: 'a漢i\u0307',
    columns: [0, 1, 3],
    codeUnitToCell: [0, 1, 2, 2],
  })
  expect(scanPositions(screen, '漢i')).toEqual([{ row: 0, col: 1, len: 3 }])
  expect(scanPositions(screen, 'x')).toEqual([])

  expect(applySearchHighlight(screen, '漢i', stylePool)).toBe(true)
  expect(cellAtIndex(screen, 1).styleId).not.toBe(stylePool.none)
  expect(cellAtIndex(screen, 3).styleId).not.toBe(stylePool.none)
  expect(cellAtIndex(screen, 4).styleId).toBe(stylePool.none)
  expect(cellAtIndex(screen, 2).styleId).toBe(stylePool.none)
})

test('finds ASCII matches without styling unrelated cells', () => {
  const stylePool = new StylePool()
  const screen = createScreen(
    4,
    1,
    stylePool,
    new CharPool(),
    new HyperlinkPool(),
  )
  for (const [col, char] of ['a', 'b', 'a', 'x'].entries()) {
    setCellAt(screen, col, 0, {
      char,
      styleId: stylePool.none,
      width: CellWidth.Narrow,
      hyperlink: undefined,
    })
  }

  expect(scanPositions(screen, 'ab')).toEqual([
    { row: 0, col: 0, len: 2 },
  ])
  expect(applySearchHighlight(screen, 'ab', stylePool)).toBe(true)
  expect(cellAtIndex(screen, 0).styleId).not.toBe(stylePool.none)
  expect(cellAtIndex(screen, 1).styleId).not.toBe(stylePool.none)
  expect(cellAtIndex(screen, 2).styleId).toBe(stylePool.none)
  expect(cellAtIndex(screen, 3).styleId).toBe(stylePool.none)
})
