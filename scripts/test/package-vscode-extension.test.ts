import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { inflateRawSync } from 'node:zlib'
import { packageVscodeExtension } from '../package-vscode-extension.js'
import { captureSync } from '../subprocess.js'
import {
  parseVsixManifestIdentity,
  parseVsixManifestVersion,
  readVsixIdentity,
  readVsixVersion,
} from '../../src/utils/vsixVersion.js'

let scratch: string
let extensionDir: string
let outFile: string

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), 'openclaude-vsix-'))
  extensionDir = join(scratch, 'extension')
  outFile = join(scratch, 'openclaude-vscode.vsix')
  mkdirSync(join(extensionDir, 'src', 'chat'), { recursive: true })
  mkdirSync(join(extensionDir, 'media'), { recursive: true })
})

afterEach(() => {
  rmSync(scratch, { recursive: true, force: true })
})

function writeFile(relativePath: string, contents: string): void {
  const absolute = join(extensionDir, relativePath)
  mkdirSync(dirname(absolute), { recursive: true })
  writeFileSync(absolute, contents)
}

function writePackageJson(overrides: Record<string, unknown> = {}): void {
  writeFile(
    'package.json',
    JSON.stringify({
      name: 'openclaude-vscode',
      publisher: 'devnull-bootloader',
      displayName: 'OpenClaude',
      description: 'OpenClaude companion & extension',
      version: '0.2.0',
      engines: { vscode: '^1.95.0' },
      categories: ['Themes', 'Other'],
      keywords: ['openclaude', 'terminal'],
      files: [
        'README.md',
        'media/**',
        'src/extension.js',
        'src/chat/**',
      ],
      ...overrides,
    }),
  )
}

// Minimal central-directory reader so the test does not depend on unzip being
// installed on the runner.
function readZipEntries(zip: Buffer): Map<string, Buffer> {
  let eocd = -1
  for (let index = zip.length - 22; index >= 0; index--) {
    if (zip.readUInt32LE(index) === 0x06054b50) {
      eocd = index
      break
    }
  }
  if (eocd < 0) throw new Error('ZIP end-of-central-directory record not found')

  const count = zip.readUInt16LE(eocd + 10)
  const directoryOffset = zip.readUInt32LE(eocd + 16)
  const entries = new Map<string, Buffer>()
  let cursor = directoryOffset

  for (let index = 0; index < count; index++) {
    if (zip.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error(`Invalid central directory header at ${cursor}`)
    }
    const method = zip.readUInt16LE(cursor + 10)
    const compressedSize = zip.readUInt32LE(cursor + 20)
    const nameLength = zip.readUInt16LE(cursor + 28)
    const extraLength = zip.readUInt16LE(cursor + 30)
    const commentLength = zip.readUInt16LE(cursor + 32)
    const localOffset = zip.readUInt32LE(cursor + 42)
    const name = zip
      .subarray(cursor + 46, cursor + 46 + nameLength)
      .toString('utf8')

    if (zip.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new Error(`Invalid local file header for ${name}`)
    }
    const localNameLength = zip.readUInt16LE(localOffset + 26)
    const localExtraLength = zip.readUInt16LE(localOffset + 28)
    const dataStart =
      localOffset + 30 + localNameLength + localExtraLength
    const compressed = zip.subarray(dataStart, dataStart + compressedSize)
    entries.set(
      name,
      method === 8 ? inflateRawSync(compressed) : Buffer.from(compressed),
    )

    cursor += 46 + nameLength + extraLength + commentLength
  }

  return entries
}

test('packages the declared files, manifest, and content types into a VSIX', () => {
  writePackageJson()
  writeFile('README.md', '# OpenClaude\n')
  writeFile('media/icon.svg', '<svg />')
  writeFile('src/extension.js', 'exports.activate = () => {}\n')
  writeFile('src/extension.test.js', 'throw new Error("not shipped")\n')
  writeFile('src/chat/chatProvider.js', 'exports.chat = 1\n')
  writeFile('src/chat/nested/helper.js', 'exports.nested = 1\n')

  const result = packageVscodeExtension({ extensionDir, outFile })

  expect(result).toEqual({
    id: 'devnull-bootloader.openclaude-vscode',
    version: '0.2.0',
    fileCount: 6,
  })

  const entries = readZipEntries(readFileSync(outFile))
  expect([...entries.keys()].sort()).toEqual([
    '[Content_Types].xml',
    'extension.vsixmanifest',
    'extension/README.md',
    'extension/media/icon.svg',
    'extension/package.json',
    'extension/src/chat/chatProvider.js',
    'extension/src/chat/nested/helper.js',
    'extension/src/extension.js',
  ])

  expect(entries.get('extension/src/extension.test.js')).toBeUndefined()

  const manifest = entries.get('extension.vsixmanifest')!.toString('utf8')
  expect(manifest).toContain('Id="openclaude-vscode"')
  expect(manifest).toContain('Publisher="devnull-bootloader"')
  expect(manifest).toContain('Version="0.2.0"')
  expect(manifest).toContain(
    'Microsoft.VisualStudio.Code.Engine" Value="^1.95.0"',
  )
  expect(manifest).toContain(
    'Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json"',
  )

  const contentTypes = entries.get('[Content_Types].xml')!.toString('utf8')
  expect(contentTypes).toContain('Extension=".js"')
  expect(contentTypes).toContain('Extension=".vsixmanifest"')

  expect(readVsixVersion(outFile)).toBe('0.2.0')
  expect(readVsixIdentity(outFile)).toEqual({
    id: 'openclaude-vscode',
    publisher: 'devnull-bootloader',
    version: '0.2.0',
  })
})

test('reads no version from a missing or invalid VSIX', () => {
  expect(readVsixVersion(join(scratch, 'missing.vsix'))).toBeNull()
  writeFileSync(outFile, 'not a zip')
  expect(readVsixVersion(outFile)).toBeNull()
})

test('reads decoded identity attributes, ignoring XML comments and character data', () => {
  const example = '<Identity Id="old" Publisher="other" Version="9.9.9" />'
  expect(parseVsixManifestIdentity(`<PackageManifest><Metadata>
    <!-- ${example} -->
    <Description><![CDATA[${example}]]></Description>
    <Identity Id="openclaude&#45;vscode" Publisher="devnull&#x2D;bootloader" Version="0.3.0" />
  </Metadata></PackageManifest>`)).toEqual({
    id: 'openclaude-vscode',
    publisher: 'devnull-bootloader',
    version: '0.3.0',
  })
})

test('accepts valid XML quoting and whitespace in the manifest identity', () => {
  expect(
    parseVsixManifestIdentity(
      '<Identity Language="en-US" Id="openclaude-vscode" Version="0.3.0" Publisher="devnull-bootloader" />',
    ),
  ).toEqual({
    id: 'openclaude-vscode',
    publisher: 'devnull-bootloader',
    version: '0.3.0',
  })
  expect(
    parseVsixManifestIdentity(
      "<Identity Version = '0.3.1' Publisher='devnull-bootloader' Id='openclaude-vscode' />",
    ),
  ).toEqual({
    id: 'openclaude-vscode',
    publisher: 'devnull-bootloader',
    version: '0.3.1',
  })
  expect(
    parseVsixManifestVersion(
      '<Metadata><DisplayName>Version="9.9.9"</DisplayName></Metadata>',
    ),
  ).toBeNull()
})

test('falls back to every file when package.json has no files list', () => {
  writePackageJson({ files: undefined })
  writeFile('README.md', '# OpenClaude\n')
  writeFile('src/extension.js', 'exports.activate = () => {}\n')

  const result = packageVscodeExtension({ extensionDir, outFile })

  expect(result.fileCount).toBe(3)
  const entries = readZipEntries(readFileSync(outFile))
  expect(entries.has('extension/src/extension.js')).toBe(true)
})

test('rejects extensions without a publisher/name/version identity', () => {
  writePackageJson({ publisher: undefined })
  writeFile('README.md', '# OpenClaude\n')

  expect(() => packageVscodeExtension({ extensionDir, outFile })).toThrow(
    'must declare name, publisher, and version',
  )
})

test.each([
  ['missing manifest', null, 0, 'Skipping VS Code extension packaging'],
  ['invalid manifest', '{', 1, 'Cannot package the VS Code extension'],
  ['packaging error', '{"version":"0.3.0"}', 1, 'Failed to package the VS Code extension'],
] as const)('a rebuild clears the previous VSIX on %s', (_, manifest, status, message) => {
  const root = join(import.meta.dir, '..', '..')
  for (const dir of ['src', 'scripts', 'node_modules']) {
    symlinkSync(join(root, dir), join(scratch, dir), 'junction')
  }
  for (const file of ['package.json', 'tsconfig.json']) {
    copyFileSync(join(root, file), join(scratch, file))
  }
  const archive = join(scratch, 'dist', 'openclaude-vscode.vsix')
  writePackageJson()
  packageVscodeExtension({ extensionDir, outFile: archive })
  if (manifest !== null) {
    const dir = join(scratch, 'vscode-extension', 'openclaude-vscode')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'package.json'), manifest)
  }

  const build = captureSync(process.execPath, ['run', 'scripts/build.ts'], {
    cwd: scratch,
    timeout: 120_000,
  })
  expect(build.error).toBeUndefined()
  expect(build.status).toBe(status)
  expect(build.stderr).toContain(message)
  expect(existsSync(archive)).toBe(false)
}, 130_000) // Allow cleanup after the private build deadline.
