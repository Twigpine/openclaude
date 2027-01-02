import { expect, test } from 'bun:test'
import { Cursor } from '../Cursor.js'

test('a combining accent keeps the next keystroke before the suffix', () => {
  const cursor = Cursor.fromText('eX', 80, 1).insert('\u0301')
  expect(cursor.insert('!').text).toBe('é!X')
})
