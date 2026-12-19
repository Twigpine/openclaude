/**
 * Packages the first-party VS Code extension as a VSIX without pulling in
 * `@vscode/vsce`. The CLI ships the resulting archive and installs it from
 * disk, so users get the OpenClaude extension instead of Anthropic's
 * `anthropic.claude-code` extension.
 *
 * A VSIX is a ZIP archive whose entries are:
 *   - `[Content_Types].xml`
 *   - `extension.vsixmanifest`
 *   - `extension/<files from the extension package.json "files" list>`
 */

import { crc32, deflateRawSync } from 'node:zlib'
import {
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'

const ZIP_VERSION = 20
const UTF8_FLAG = 0x0800
const DEFLATE_METHOD = 8
const DOS_DATE_1980_01_01 = 0x0021

const SKIPPED_DIRECTORIES = new Set(['node_modules', '.git', '.vscode', 'out'])

type VsixFile = {
  name: string
  data: Buffer
}

type ExtensionPackageJson = {
  name?: string
  publisher?: string
  displayName?: string
  description?: string
  version?: string
  files?: string[]
  keywords?: string[]
  categories?: string[]
  engines?: { vscode?: string }
  icon?: string
  repository?: string | { type?: string; url?: string; directory?: string }
}

export type PackageVscodeExtensionOptions = {
  extensionDir: string
  outFile: string
}

export type PackagedVscodeExtension = {
  id: string
  version: string
  fileCount: number
}

function toPosixPath(value: string): string {
  return value.split(sep).join('/')
}

function walkFiles(root: string): string[] {
  const files: string[] = []
  const visit = (directory: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (SKIPPED_DIRECTORIES.has(entry.name)) continue
        visit(join(directory, entry.name))
      } else if (entry.isFile()) {
        files.push(
          toPosixPath(relative(root, join(directory, entry.name))),
        )
      }
    }
  }
  visit(root)
  return files.sort()
}

function expandFilePatterns(root: string, patterns: string[]): string[] {
  // Always ship the manifest source, even when the package.json "files" list
  // omits it. VS Code reads `extension/package.json` from the VSIX.
  const required = new Set(['package.json'])
  if (patterns.length === 0) {
    return [...new Set([...required, ...walkFiles(root)])].sort()
  }

  const matchers = patterns.map(pattern => {
    const escaped = toPosixPath(pattern)
      .replace(/\/+$/, '')
      .replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replace(/\*\*/g, '\u0000')
      .replace(/\*/g, '[^/]*')
      .replace(/\?/g, '[^/]')
      .replace(/\u0000/g, '.*')
    return new RegExp(`^${escaped}$`)
  })

  const matched = walkFiles(root).filter(file =>
    matchers.some(matcher => matcher.test(file)),
  )
  return [...new Set([...required, ...matched])].sort()
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

function repositoryUrl(pkg: ExtensionPackageJson): string | undefined {
  const repository = pkg.repository
  if (typeof repository === 'string') return repository
  return repository?.url
}

function buildManifest(pkg: ExtensionPackageJson, id: string): string {
  const displayName = escapeXml(pkg.displayName ?? pkg.name ?? id)
  const description = escapeXml(pkg.description ?? '')
  const tags = escapeXml((pkg.keywords ?? []).join(','))
  const categories = escapeXml((pkg.categories ?? []).join(','))
  const engine = escapeXml(pkg.engines?.vscode ?? '*')
  const source = escapeXml(repositoryUrl(pkg) ?? '')
  const icon = pkg.icon
    ? `    <Icon>extension/${escapeXml(pkg.icon)}</Icon>\n`
    : ''

  return `<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011" xmlns:d="http://schemas.microsoft.com/developer/vsx-schema-design/2011">
  <Metadata>
    <Identity Language="en-US" Id="${escapeXml(pkg.name ?? '')}" Version="${escapeXml(pkg.version ?? '')}" Publisher="${escapeXml(pkg.publisher ?? '')}" />
    <DisplayName>${displayName}</DisplayName>
    <Description xml:space="preserve">${description}</Description>
    <Tags>${tags}</Tags>
    <Categories>${categories}</Categories>
    <GalleryFlags>Public</GalleryFlags>
${icon}    <Properties>
      <Property Id="Microsoft.VisualStudio.Code.Engine" Value="${engine}" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionDependencies" Value="" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionPack" Value="" />
      <Property Id="Microsoft.VisualStudio.Services.Links.Source" Value="${source}" />
    </Properties>
  </Metadata>
  <Installation>
    <InstallationTarget Id="Microsoft.VisualStudio.Code" />
  </Installation>
  <Dependencies />
  <Assets>
    <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true" />
  </Assets>
</PackageManifest>
`
}

const CONTENT_TYPES = `<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension=".json" ContentType="application/json" />
  <Default Extension=".js" ContentType="application/javascript" />
  <Default Extension=".css" ContentType="text/css" />
  <Default Extension=".html" ContentType="text/html" />
  <Default Extension=".md" ContentType="text/markdown" />
  <Default Extension=".png" ContentType="image/png" />
  <Default Extension=".svg" ContentType="image/svg+xml" />
  <Default Extension=".vsixmanifest" ContentType="text/xml" />
  <Default Extension=".xml" ContentType="text/xml" />
</Types>
`

function createZip(entries: VsixFile[]): Buffer {
  const localParts: Buffer[] = []
  const centralParts: Buffer[] = []
  let offset = 0

  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8')
    const checksum = crc32(entry.data) >>> 0
    const compressed = deflateRawSync(entry.data)

    const localHeader = Buffer.alloc(30)
    localHeader.writeUInt32LE(0x04034b50, 0)
    localHeader.writeUInt16LE(ZIP_VERSION, 4)
    localHeader.writeUInt16LE(UTF8_FLAG, 6)
    localHeader.writeUInt16LE(DEFLATE_METHOD, 8)
    localHeader.writeUInt16LE(0, 10)
    localHeader.writeUInt16LE(DOS_DATE_1980_01_01, 12)
    localHeader.writeUInt32LE(checksum, 14)
    localHeader.writeUInt32LE(compressed.length, 18)
    localHeader.writeUInt32LE(entry.data.length, 22)
    localHeader.writeUInt16LE(name.length, 26)
    localHeader.writeUInt16LE(0, 28)
    localParts.push(localHeader, name, compressed)

    const centralHeader = Buffer.alloc(46)
    centralHeader.writeUInt32LE(0x02014b50, 0)
    centralHeader.writeUInt16LE(ZIP_VERSION, 4)
    centralHeader.writeUInt16LE(ZIP_VERSION, 6)
    centralHeader.writeUInt16LE(UTF8_FLAG, 8)
    centralHeader.writeUInt16LE(DEFLATE_METHOD, 10)
    centralHeader.writeUInt16LE(0, 12)
    centralHeader.writeUInt16LE(DOS_DATE_1980_01_01, 14)
    centralHeader.writeUInt32LE(checksum, 16)
    centralHeader.writeUInt32LE(compressed.length, 20)
    centralHeader.writeUInt32LE(entry.data.length, 24)
    centralHeader.writeUInt16LE(name.length, 28)
    centralHeader.writeUInt16LE(0, 30)
    centralHeader.writeUInt16LE(0, 32)
    centralHeader.writeUInt16LE(0, 34)
    centralHeader.writeUInt16LE(0, 36)
    centralHeader.writeUInt32LE(0, 38)
    centralHeader.writeUInt32LE(offset, 42)
    centralParts.push(centralHeader, name)

    offset += localHeader.length + name.length + compressed.length
  }

  const centralDirectory = Buffer.concat(centralParts)
  const endOfCentralDirectory = Buffer.alloc(22)
  endOfCentralDirectory.writeUInt32LE(0x06054b50, 0)
  endOfCentralDirectory.writeUInt16LE(0, 4)
  endOfCentralDirectory.writeUInt16LE(0, 6)
  endOfCentralDirectory.writeUInt16LE(entries.length, 8)
  endOfCentralDirectory.writeUInt16LE(entries.length, 10)
  endOfCentralDirectory.writeUInt32LE(centralDirectory.length, 12)
  endOfCentralDirectory.writeUInt32LE(offset, 16)
  endOfCentralDirectory.writeUInt16LE(0, 20)

  return Buffer.concat([
    ...localParts,
    centralDirectory,
    endOfCentralDirectory,
  ])
}

export function packageVscodeExtension(
  options: PackageVscodeExtensionOptions,
): PackagedVscodeExtension {
  const extensionDir = resolve(options.extensionDir)
  const packageJsonPath = join(extensionDir, 'package.json')
  const pkg = JSON.parse(
    readFileSync(packageJsonPath, 'utf8'),
  ) as ExtensionPackageJson

  if (!pkg.name || !pkg.publisher || !pkg.version) {
    throw new Error(
      `${packageJsonPath} must declare name, publisher, and version to build a VSIX`,
    )
  }

  const id = `${pkg.publisher}.${pkg.name}`
  const includedFiles = expandFilePatterns(
    extensionDir,
    Array.isArray(pkg.files) ? pkg.files : [],
  )
  for (const file of includedFiles) {
    if (!statSync(join(extensionDir, file)).isFile()) {
      throw new Error(`Included path is not a file: ${file}`)
    }
  }

  const entries: VsixFile[] = [
    { name: '[Content_Types].xml', data: Buffer.from(CONTENT_TYPES, 'utf8') },
    {
      name: 'extension.vsixmanifest',
      data: Buffer.from(buildManifest(pkg, id), 'utf8'),
    },
    ...includedFiles.map(file => ({
      name: `extension/${file}`,
      data: readFileSync(join(extensionDir, file)),
    })),
  ]

  mkdirSync(dirname(resolve(options.outFile)), { recursive: true })
  writeFileSync(options.outFile, createZip(entries))

  return { id, version: pkg.version, fileCount: includedFiles.length }
}

if (import.meta.main) {
  const repoRoot = resolve(import.meta.dir, '..')
  const result = packageVscodeExtension({
    extensionDir: join(repoRoot, 'vscode-extension', 'openclaude-vscode'),
    outFile: join(repoRoot, 'dist', 'openclaude-vscode.vsix'),
  })
  console.log(
    `✓ Packaged ${result.id}@${result.version} (${result.fileCount} files) → dist/openclaude-vscode.vsix`,
  )
}
