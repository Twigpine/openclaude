import { expect, test } from 'bun:test'
import { PassThrough } from 'node:stream'
import { stripVTControlCharacters } from 'node:util'
import React from 'react'

import { createRoot } from '../../../ink.js'
import { KeybindingSetup } from '../../../keybindings/KeybindingProviderSetup.js'
import { AppStateProvider } from '../../../state/AppState.js'
import { buildFinalValues, PluginOptionsDialog } from '.././PluginOptionsDialog.js'

test('Enter accepts the displayed plugin option default', async () => {
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode() {},
    ref() {},
    unref() {},
  })
  const stdout = Object.assign(new PassThrough(), { columns: 80 })
  let output = ''
  const rendered = Promise.withResolvers<void>()
  stdout.on('data', chunk => {
    output += chunk.toString()
    if (output.includes('Save configuration')) rendered.resolve()
  })
  const saved = Promise.withResolvers<unknown>()
  const root = await createRoot({
    stdin: stdin as unknown as NodeJS.ReadStream,
    stdout: stdout as unknown as NodeJS.WriteStream,
    patchConsole: false,
  })
  try {
    root.render(
      <AppStateProvider>
        <KeybindingSetup>
          <PluginOptionsDialog
            title="Configure demo"
            subtitle="Plugin options"
            configSchema={{
              ttl: {
                type: 'string',
                title: 'TTL',
                description: 'Cache duration',
                options: ['5m', '1h'],
                default: '5m',
              },
            }}
            initialValues={{}}
            onSave={saved.resolve}
            onCancel={() => {}}
          />
        </KeybindingSetup>
      </AppStateProvider>,
    )
    await rendered.promise
    expect(stripVTControlCharacters(output)).toContain('5m')
    stdin.write('\r')
    expect(await saved.promise).toEqual({ ttl: '5m' })
  } finally {
    root.unmount()
    stdin.end()
    stdout.end()
  }
})

test('accepting a list preserves its entries and a blank secret keeps its default', () => {
  const field = { type: 'string', title: 'Example', description: 'Example' } as const
  const schema = {
    names: { ...field, multiple: true, default: ['a,b', 'c'] },
    token: { ...field, sensitive: true, default: 'hidden' },
  }
  expect(buildFinalValues(
    Object.keys(schema),
    { names: 'a,b,c', token: '' },
    schema,
    undefined,
  )).toEqual({ names: ['a,b', 'c'] })
})
