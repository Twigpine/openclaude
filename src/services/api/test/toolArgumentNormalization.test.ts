import { describe, expect, test } from 'bun:test'
import {
  hasToolFieldMapping,
  normalizeToolArguments,
} from '../toolArgumentNormalization'

describe('normalizeToolArguments', () => {
  describe('Bash tool', () => {
    test('wraps plain string into { command }', () => {
      expect(normalizeToolArguments('Bash', 'pwd')).toEqual({ command: 'pwd' })
    })

    test('wraps multi-word command', () => {
      expect(normalizeToolArguments('Bash', 'ls -la /tmp')).toEqual({
        command: 'ls -la /tmp',
      })
    })

    test('passes through structured JSON object', () => {
      expect(
        normalizeToolArguments('Bash', '{"command":"echo hi"}'),
      ).toEqual({ command: 'echo hi' })
    })

    test('returns empty object for blank string', () => {
      expect(normalizeToolArguments('Bash', '')).toEqual({})
      expect(normalizeToolArguments('Bash', '   ')).toEqual({})
    })

    test('returns parsed blank for JSON-encoded blank string', () => {
      expect(normalizeToolArguments('Bash', '""')).toEqual('')
      expect(normalizeToolArguments('Bash', '"  "')).toEqual('  ')
    })

    test('returns empty object for malformed structured object literal', () => {
      expect(normalizeToolArguments('Bash', '{ "command": "pwd"')).toEqual({})
    })

    test.each([
      ['{command:"pwd"}'],
      ["{'command':'pwd'}"],
      ['{command: pwd}'],
    ])(
      'returns empty object for malformed object-shaped string %s (does not wrap into command)',
      (input) => {
        expect(normalizeToolArguments('Bash', input)).toEqual({})
      },
    )

    test.each([
      ['false', false],
      ['null', null],
      ['[]', [] as unknown[]],
      ['0', 0],
      ['true', true],
      ['123', 123],
    ])(
      'preserves JSON literal %s as-is (does not wrap into command)',
      (input, expected) => {
        expect(normalizeToolArguments('Bash', input)).toEqual(expected)
      },
    )

    test('wraps JSON-encoded string into { command }', () => {
      expect(normalizeToolArguments('Bash', '"pwd"')).toEqual({
        command: 'pwd',
      })
    })
  })

  describe('undefined arguments', () => {
    test('returns empty object for undefined', () => {
      expect(normalizeToolArguments('Bash', undefined)).toEqual({})
      expect(normalizeToolArguments('UnknownTool', undefined)).toEqual({})
    })
  })

  describe('known file/search tools', () => {
    test.each([
      ['Read', '/home/user/file.txt', { file_path: '/home/user/file.txt' }],
      ['Read', '"/home/user/file.txt"', { file_path: '/home/user/file.txt' }],
      ['Write', '/tmp/out.txt', { file_path: '/tmp/out.txt' }],
      ['Edit', '/tmp/edit.ts', { file_path: '/tmp/edit.ts' }],
      ['Glob', '**/*.ts', { pattern: '**/*.ts' }],
      ['Grep', 'TODO', { pattern: 'TODO' }],
    ] as const)('%s wraps plain/JSON string into expected field', (tool, raw, expected) => {
      expect(normalizeToolArguments(tool, raw)).toEqual(expected)
    })

    test('passes through structured JSON objects unchanged', () => {
      expect(
        normalizeToolArguments('Read', '{"file_path":"/tmp/f.txt","limit":10}'),
      ).toEqual({ file_path: '/tmp/f.txt', limit: 10 })
    })
  })

  describe('unknown tools', () => {
    test('returns empty object for plain string (no known field mapping)', () => {
      expect(normalizeToolArguments('UnknownTool', 'some value')).toEqual({})
    })

    test('passes through structured JSON object', () => {
      expect(
        normalizeToolArguments('UnknownTool', '{"key":"val"}'),
      ).toEqual({ key: 'val' })
    })

    test('preserves JSON literals as-is', () => {
      expect(normalizeToolArguments('UnknownTool', 'false')).toEqual(false)
      expect(normalizeToolArguments('UnknownTool', 'null')).toEqual(null)
      expect(normalizeToolArguments('UnknownTool', '[]')).toEqual([])
    })

    test('returns parsed string for JSON-encoded string on unknown tools', () => {
      expect(normalizeToolArguments('UnknownTool', '"hello"')).toEqual(
        'hello',
      )
    })
  })

  // A provider-supplied tool-call name that collides with an Object.prototype
  // member must NOT resolve to an inherited value through the plain-object
  // lookup table. Before the Object.hasOwn guard, `'constructor' in fields`
  // was true and `fields['constructor']` was the Object constructor function,
  // so a JSON-encoded string argument was wrapped into a garbage-keyed object
  // ({ 'function Object() { [native code] }': 'hello' }) instead of passing
  // through unchanged.
  describe('prototype-polluting tool names', () => {
    test.each([
      'constructor',
      '__proto__',
      'toString',
      'valueOf',
      'hasOwnProperty',
      'isPrototypeOf',
    ])('%s is not treated as a known field mapping', (toolName) => {
      expect(hasToolFieldMapping(toolName)).toBe(false)
    })

    test('does not wrap a plain string for a proto-chain tool name', () => {
      expect(normalizeToolArguments('constructor', 'hello')).toEqual({})
      expect(normalizeToolArguments('toString', 'hello')).toEqual({})
    })

    test('preserves a JSON-encoded string for a proto-chain tool name', () => {
      expect(normalizeToolArguments('constructor', '"hello"')).toEqual('hello')
      expect(normalizeToolArguments('valueOf', '"x"')).toEqual('x')
    })
  })

  describe('hasToolFieldMapping', () => {
    test('true for own known tools, false otherwise', () => {
      expect(hasToolFieldMapping('Bash')).toBe(true)
      expect(hasToolFieldMapping('Read')).toBe(true)
      expect(hasToolFieldMapping('UnknownTool')).toBe(false)
    })
  })
})
