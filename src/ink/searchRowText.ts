import { CellWidth, cellAtIndex, type Screen } from './screen.js'

export type SearchRowText = {
  text: string
  columns: number[]
  codeUnitToCell: number[]
}

/** Build lowercased search text and map its positions back to screen cells. */
export function buildSearchRowText(
  screen: Screen,
  row: number,
): SearchRowText {
  const rowOffset = row * screen.width
  let text = ''
  const columns: number[] = []
  const codeUnitToCell: number[] = []

  for (let col = 0; col < screen.width; col++) {
    const index = rowOffset + col
    const cell = cellAtIndex(screen, index)
    if (
      cell.width === CellWidth.SpacerTail ||
      cell.width === CellWidth.SpacerHead ||
      screen.noSelect[index] === 1
    ) {
      continue
    }

    const lowercased = cell.char.toLowerCase()
    const cellIndex = columns.length
    for (let i = 0; i < lowercased.length; i++) {
      codeUnitToCell.push(cellIndex)
    }
    text += lowercased
    columns.push(col)
  }

  return { text, columns, codeUnitToCell }
}
