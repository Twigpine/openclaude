import { describe, expect, test } from 'bun:test'

import { categorize, stripNonCode, totalOf } from '../any-usage-report.js'

describe('any usage report categorization', () => {
  test('counts direct any type aliases', () => {
    const counts = categorize(
      stripNonCode('type Opaque = any\nexport type Generic<T> = any[]'),
    )

    expect(counts.typeAlias).toBe(2)
    expect(totalOf(counts)).toBe(2)
  })

  test('separates index signatures from annotations', () => {
    const counts = categorize(
      stripNonCode('interface Open { [key: string]: any }'),
    )

    expect(counts.annotation).toBe(0)
    expect(counts.indexSig).toBe(1)
  })

  test('does not count aliases inside comments or strings', () => {
    const counts = categorize(
      stripNonCode(
        "// type Commented = any\n// @ts-expect-error -- type Legacy = any\nconst text = 'type StringValue = any'\ntype Real = any",
      ),
    )

    expect(counts.typeAlias).toBe(1)
    expect(counts.ignore).toBe(1)
  })
})
