import { describe, expect, test } from 'bun:test'

import {
  createThinkTagFilter,
  stripThinkTags,
} from '../thinkTagSanitizer.ts'

describe('stripThinkTags — whole-text cleanup', () => {
  test('strips closed, case-insensitive, attributed, and multiple think/reasoning blocks', () => {
    expect(stripThinkTags('<think>reasoning</think>Hello')).toBe('Hello')
    expect(stripThinkTags('<THINKING>x</THINKING>out')).toBe('out')
    expect(stripThinkTags('<REASONING_SCRATCHPAD>plan</REASONING_SCRATCHPAD>Answer')).toBe('Answer')
    expect(stripThinkTags('<think id="plan-1">reason</think>ok')).toBe('ok')
    expect(stripThinkTags('<think>a</think>B<think>c</think>D')).toBe('BD')
    expect(stripThinkTags('use <div> and <span>')).toBe('use <div> and <span>')
  })

  test('handles unterminated, orphan, and nested-looking tags at block boundaries', () => {
    expect(stripThinkTags('<think>reasoning that never closes')).toBe('')
    expect(stripThinkTags('Answer: 42\n<think>second-guess myself')).toBe('Answer: 42')
    expect(stripThinkTags('trailing </think>done')).toBe('trailing done')
    expect(stripThinkTags('<think><think>x</think></think>y')).toBe('y')
  })
})

describe('createThinkTagFilter — streaming state machine', () => {
  test('handles open tag split across deltas', () => {
    const f = createThinkTagFilter()
    expect(f.feed('before<th')).toBe('before')
    expect(f.feed('ink>reason</think>after')).toBe('after')
    expect(f.flush()).toBe('')
  })

  test('handles close tag split across deltas', () => {
    const f = createThinkTagFilter()
    expect(f.feed('<think>reason</th')).toBe('')
    expect(f.feed('ink>keep')).toBe('keep')
    expect(f.flush()).toBe('')
  })

  test('handles tag split on bare < boundary', () => {
    const f = createThinkTagFilter()
    expect(f.feed('leading <')).toBe('leading ')
    expect(f.feed('think>inner</think>tail')).toBe('tail')
    expect(f.flush()).toBe('')
  })

  test('preserves partial non-tag < at boundary when next char rules it out', () => {
    const f = createThinkTagFilter()
    expect(f.feed('pre<d')).toBe('pre<d')
    expect(f.feed('iv>rest')).toBe('iv>rest')
    expect(f.flush()).toBe('')
  })

  test('unterminated open tag — flush drops remainder', () => {
    const f = createThinkTagFilter()
    expect(f.feed('<think>reasoning with no close ')).toBe('')
    expect(f.feed('and more reasoning')).toBe('')
    expect(f.flush()).toBe('')
    expect(f.isInsideBlock()).toBe(false)
  })

  test('flush emits bare < but drops partial tag-name prefix at end', () => {
    const f1 = createThinkTagFilter()
    expect(f1.feed('x <')).toBe('x ')
    expect(f1.flush()).toBe('<')

    const f2 = createThinkTagFilter()
    expect(f2.feed('x <thi')).toBe('x ')
    expect(f2.flush()).toBe('')
  })

  test('mid-delta transition: content, reasoning, content', () => {
    const f = createThinkTagFilter()
    expect(f.feed('Answer: 42\n<think>')).toBe('Answer: 42\n')
    expect(f.feed('double-check')).toBe('')
    expect(f.feed('</think>\nDone')).toBe('\nDone')
    expect(f.flush()).toBe('')
  })

  test('orphan close tag mid-stream is stripped on flush via safety-net behavior', () => {
    // Filter alone treats orphan close as "we're not inside", so it emits as-is.
    // Safety net (stripThinkTags on final text) removes orphans.
    const f = createThinkTagFilter()
    const chunk1 = f.feed('trailing ')
    const chunk2 = f.feed('</think>done')
    const final = chunk1 + chunk2 + f.flush()
    // Orphan close appears in stream output; safety net cleans it
    expect(stripThinkTags(final)).toBe('trailing done')
  })
})
