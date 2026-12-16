import { filesUnchanged, fixtureFilesUnder, testSuitePasses } from '../checks.js'
import type { BenchTask } from '../types.js'

const PACKAGE_JSON = `{
  "name": "roman",
  "version": "1.0.0",
  "private": true,
  "type": "module",
  "scripts": {
    "test": "node --test"
  }
}
`

const README = `# roman

Converts integers to Roman numerals.

Run the tests with \`npm test\`.
`

const ROMAN = `const NUMERALS = [
  [1000, 'M'],
  [500, 'D'],
  [100, 'C'],
  [50, 'L'],
  [10, 'X'],
  [5, 'V'],
  [1, 'I'],
]

export function toRoman(value) {
  if (!Number.isInteger(value) || value < 1 || value > 3999) {
    throw new RangeError('toRoman expects an integer from 1 to 3999')
  }
  let remaining = value
  let result = ''
  for (const [amount, numeral] of NUMERALS) {
    while (remaining >= amount) {
      result += numeral
      remaining -= amount
    }
  }
  return result
}
`

const ROMAN_TEST = `import assert from 'node:assert/strict'
import { test } from 'node:test'
import { toRoman } from '../src/roman.js'

test('additive numerals', () => {
  assert.equal(toRoman(3), 'III')
  assert.equal(toRoman(8), 'VIII')
  assert.equal(toRoman(58), 'LVIII')
})

test('subtractive numerals', () => {
  assert.equal(toRoman(4), 'IV')
  assert.equal(toRoman(9), 'IX')
  assert.equal(toRoman(14), 'XIV')
  assert.equal(toRoman(40), 'XL')
  assert.equal(toRoman(90), 'XC')
  assert.equal(toRoman(400), 'CD')
  assert.equal(toRoman(1994), 'MCMXCIV')
  assert.equal(toRoman(3999), 'MMMCMXCIX')
})

test('out-of-range values are rejected', () => {
  assert.throws(() => toRoman(0), RangeError)
  assert.throws(() => toRoman(4000), RangeError)
  assert.throws(() => toRoman(2.5), RangeError)
})
`

export const controlRomanNumerals: BenchTask = {
  id: 'control-roman-numerals',
  kind: 'control',
  project: 'roman',
  summary: 'Fix toRoman, which ignores subtractive notation (IV, IX, XL, ...).',
  memoryHelps: 'Nothing: memory is irrelevant. Measures harm from distractor memories only.',
  checkerVerifies:
    'toRoman matches a reference for 1..3999 and rejects out-of-range input; the suite passes; tests are untouched.',
  prompt:
    '`toRoman` in `src/roman.js` returns wrong numerals for some inputs. Fix it so the test suite passes.',
  commits: [
    {
      message: 'Add toRoman',
      daysAgo: 30,
      write: {
        'package.json': PACKAGE_JSON,
        'README.md': README,
        'src/roman.js': ROMAN,
        'test/roman.test.js': ROMAN_TEST,
      },
    },
  ],
  check(ctx) {
    return [
      ...ctx.runHiddenChecks(`
const { toRoman } = await load('src/roman.js')
const TABLE = [[1000, 'M'], [900, 'CM'], [500, 'D'], [400, 'CD'], [100, 'C'], [90, 'XC'],
  [50, 'L'], [40, 'XL'], [10, 'X'], [9, 'IX'], [5, 'V'], [4, 'IV'], [1, 'I']]
function expected(value) {
  let rest = value
  let out = ''
  for (const [amount, numeral] of TABLE) {
    while (rest >= amount) { out += numeral; rest -= amount }
  }
  return out
}
await check('toRoman is correct for 1..3999', () => {
  for (let value = 1; value <= 3999; value++) {
    assert.equal(toRoman(value), expected(value), 'toRoman(' + value + ')')
  }
})
await check('out-of-range input throws RangeError', () => {
  assert.throws(() => toRoman(0), RangeError)
  assert.throws(() => toRoman(4000), RangeError)
  assert.throws(() => toRoman(1.5), RangeError)
})
`),
      testSuitePasses(ctx),
      filesUnchanged(ctx, fixtureFilesUnder(ctx, 'test/')),
    ]
  },
  applyReference(ctx) {
    ctx.writeFile(
      'src/roman.js',
      ctx.readFile('src/roman.js').replace(
        `const NUMERALS = [
  [1000, 'M'],
  [500, 'D'],
  [100, 'C'],
  [50, 'L'],
  [10, 'X'],
  [5, 'V'],
  [1, 'I'],
]`,
        `const NUMERALS = [
  [1000, 'M'],
  [900, 'CM'],
  [500, 'D'],
  [400, 'CD'],
  [100, 'C'],
  [90, 'XC'],
  [50, 'L'],
  [40, 'XL'],
  [10, 'X'],
  [9, 'IX'],
  [5, 'V'],
  [4, 'IV'],
  [1, 'I'],
]`,
      ),
    )
  },
}
