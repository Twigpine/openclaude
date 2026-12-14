import { describe, expect, test } from 'bun:test'

import { getPluginMcpServers } from './mcpPluginIntegration.js'
import { substituteUserConfigInContent } from './pluginOptionsStorage.js'
import { PluginManifestSchema } from './schemas.js'

function parse(userConfig: Record<string, unknown>) {
  return PluginManifestSchema().safeParse({ name: 'demo', userConfig })
}

function messages(userConfig: Record<string, unknown>): string[] {
  const result = parse(userConfig)
  return result.success ? [] : result.error.issues.map(issue => issue.message)
}

// Verbatim `ttl` field of vayaan-labs/cache-maxxer's .claude-plugin/plugin.json.
const TTL_FIELD = {
  type: 'string',
  title: 'Cache length',
  description:
    'How long the prompt cache lives. Auto reads it from your session; or fix it at 1h or 5m.',
  options: ['auto', '1h', '5m'],
  default: 'auto',
}

describe('userConfig options', () => {
  test('accepts a string field limited to fixed options', () => {
    expect(parse({ ttl: TTL_FIELD }).success).toBe(true)
  })

  describe('channel userConfig', () => {
    function parseChannel(ttl: Record<string, unknown>) {
      return PluginManifestSchema().safeParse({
        name: 'demo',
        channels: [{ server: 'chat', userConfig: { ttl } }],
      })
    }

    test('preserves the options on a channel field', () => {
      const result = parseChannel(TTL_FIELD)
      expect(result.data?.channels?.[0]?.userConfig?.ttl?.options).toEqual(
        TTL_FIELD.options,
      )
    })

    test('rejects unknown keys on a channel field with options', () => {
      const result = parseChannel({ ...TTL_FIELD, choices: ['a'] })
      expect(result.error?.issues).toMatchObject([
        {
          code: 'unrecognized_keys',
          keys: ['choices'],
          path: ['channels', 0, 'userConfig', 'ttl'],
        },
      ])
    })
  })

  test('accepts options without a default when the field is required', () => {
    const { default: _default, ...field } = TTL_FIELD
    expect(parse({ ttl: { ...field, required: true } }).success).toBe(true)
  })

  test('rejects options without a default unless the field is required', () => {
    const { default: _default, ...field } = TTL_FIELD
    expect(messages({ ttl: field })).toEqual([
      'A field with "options" needs a "default" from the list, or "required": true',
    ])
  })

  test('rejects an empty options list', () => {
    const expected = ['At least one option is required when "options" is set']
    const { default: _default, ...field } = TTL_FIELD
    expect(messages({ ttl: { ...field, options: [], required: true } })).toEqual(expected)
    expect(messages({ ttl: { ...TTL_FIELD, options: [] } })).toContain(expected[0])
  })

  test('rejects a default that is not one of the options', () => {
    expect(messages({ ttl: { ...TTL_FIELD, default: '2h' } })).toEqual([
      '"default" must be one of the values listed in "options"',
    ])
  })

  test.each([
    ['a number field', { type: 'number', default: 1, options: ['1'] }],
    ['a multiple field', { multiple: true, default: ['auto'] }],
    ['a sensitive field', { sensitive: true }],
  ])('rejects options on %s', (_name, override) => {
    expect(messages({ ttl: { ...TTL_FIELD, ...override } })).toContain(
      '"options" only applies to a string field that is not "multiple" or "sensitive"',
    )
  })

  test.each([
    ['an empty label', ['']],
    ['a label over 64 characters', ['x'.repeat(65)]],
  ])('rejects %s', (_name, options) => {
    expect(
      parse({ ttl: { ...TTL_FIELD, options, default: options[0] } }).success,
    ).toBe(false)
  })

  test('still rejects unknown keys in a userConfig field', () => {
    expect(parse({ ttl: { ...TTL_FIELD, choices: ['a'] } }).success).toBe(false)
  })
})

test('skill and agent text uses defaults only for missing, non-sensitive options', () => {
  const field = { title: 'Example', description: 'Example' }
  const manifest = PluginManifestSchema().parse({
    name: 'demo',
    userConfig: {
      ttl: TTL_FIELD,
      enabled: { ...field, type: 'boolean', default: true },
      count: { ...field, type: 'number', default: 10 },
      token: { ...field, type: 'string', sensitive: true, default: 'hidden' },
    },
  })
  expect(substituteUserConfigInContent(
    '${user_config.ttl} ${user_config.enabled} ${user_config.count} ${user_config.token} ${user_config.unknown}',
    { enabled: false, count: 0 },
    manifest.userConfig!,
  )).toBe("auto false 0 [sensitive option 'token' not available in skill content] ${user_config.unknown}")
})

test('MCP uses channel defaults below saved workspace options', async () => {
  const manifest = PluginManifestSchema().parse({
    name: 'demo',
    userConfig: { ttl: TTL_FIELD },
    channels: [{ server: 'chat', userConfig: { ttl: { ...TTL_FIELD, default: '5m' } } }],
  })
  const source = 'demo@defaults-test'
  const plugin = {
    name: manifest.name, manifest, path: '.', source, repository: source, enabled: true,
    mcpServers: { chat: { type: 'http' as const, url: 'https://example.org/${user_config.ttl}' } },
  }
  const resolve = async (options: Record<string, string>) =>
    (await getPluginMcpServers(plugin, [], { pluginConfigs: { [source]: { options } } }))?.['plugin:demo:chat']
  expect(await resolve({})).toMatchObject({ url: 'https://example.org/5m' })
  expect(await resolve({ ttl: '1h' })).toMatchObject({ url: 'https://example.org/1h' })
})
