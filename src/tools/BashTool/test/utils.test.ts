import { describe, expect, test } from 'bun:test'
import { formatOutput, selectFailureOutput } from '../utils.js'

describe('formatOutput truncation boundaries', () => {
  test('truncated output counts only fully-omitted lines', () => {
    const prev = process.env.BASH_MAX_OUTPUT_LENGTH
    process.env.BASH_MAX_OUTPUT_LENGTH = '20'
    try {
      const content = `${'A'.repeat(20)}\nB\nC\nD`
      const result = formatOutput(content)
      expect(result.truncatedContent).toContain('[3 lines truncated]')
      expect(result.totalLines).toBe(4)
    } finally {
      if (prev === undefined) {
        delete process.env.BASH_MAX_OUTPUT_LENGTH
      } else {
        process.env.BASH_MAX_OUTPUT_LENGTH = prev
      }
    }
  })

  test('truncated output counts the first line omitted at a line boundary', () => {
    const prev = process.env.BASH_MAX_OUTPUT_LENGTH
    process.env.BASH_MAX_OUTPUT_LENGTH = '20'
    try {
      const content = `${'A'.repeat(19)}\nB\nC\nD`
      const result = formatOutput(content)
      expect(result.truncatedContent).toContain('[3 lines truncated]')
      expect(result.totalLines).toBe(4)
    } finally {
      if (prev === undefined) {
        delete process.env.BASH_MAX_OUTPUT_LENGTH
      } else {
        process.env.BASH_MAX_OUTPUT_LENGTH = prev
      }
    }
  })
})

describe('selectFailureOutput (#1231)', () => {
  test('prefers accumulator, then stdout, then streamed progress output, ignoring whitespace-only bodies', () => {
    expect(selectFailureOutput('build failed\nerror: missing tsc', 'unused', 'also unused'))
      .toBe('build failed\nerror: missing tsc')
    expect(selectFailureOutput('', 'stdout body', 'unused')).toBe('stdout body')
    expect(selectFailureOutput('   \n\n  ', 'real stdout', 'unused')).toBe('real stdout')
    expect(selectFailureOutput('', '', 'streamed line 1\nstreamed line 2'))
      .toBe('streamed line 1\nstreamed line 2')
    expect(selectFailureOutput('', undefined, 'tsc error TS2305\nbuild halted'))
      .toBe('tsc error TS2305\nbuild halted')
    expect(selectFailureOutput('', undefined, '')).toBe('')
    expect(selectFailureOutput('', '', '   \n  \n')).toBe('')
  })
})
