/**
 * Reads the extension version from a VSIX without unpacking it to disk.
 *
 * The CLI compares the installed extension version against the archive it is
 * about to install, so the archive is the source of truth even when
 * `OPENCLAUDE_VSCODE_EXTENSION_VSIX` points at a locally built package.
 */

import { inflateRawSync } from 'node:zlib'
import { readFileSync } from 'node:fs'

const EOCD_SIGNATURE = 0x06054b50
const CENTRAL_DIRECTORY_SIGNATURE = 0x02014b50
const LOCAL_FILE_SIGNATURE = 0x04034b50
const EOCD_SIZE = 22
const CENTRAL_DIRECTORY_HEADER_SIZE = 46
const LOCAL_FILE_HEADER_SIZE = 30
const STORED_METHOD = 0
const DEFLATE_METHOD = 8
const MANIFEST_PATH = 'extension.vsixmanifest'

function findEndOfCentralDirectory(zip: Buffer): number | null {
  if (zip.length < EOCD_SIZE) return null
  for (let index = zip.length - EOCD_SIZE; index >= 0; index--) {
    if (zip.readUInt32LE(index) === EOCD_SIGNATURE) {
      return index
    }
  }
  return null
}

function readZipEntry(zip: Buffer, wantedPath: string): Buffer | null {
  const eocd = findEndOfCentralDirectory(zip)
  if (eocd === null) return null

  const entryCount = zip.readUInt16LE(eocd + 10)
  let cursor = zip.readUInt32LE(eocd + 16)

  for (let index = 0; index < entryCount; index++) {
    if (
      cursor + CENTRAL_DIRECTORY_HEADER_SIZE > zip.length ||
      zip.readUInt32LE(cursor) !== CENTRAL_DIRECTORY_SIGNATURE
    ) {
      return null
    }

    const method = zip.readUInt16LE(cursor + 10)
    const compressedSize = zip.readUInt32LE(cursor + 20)
    const nameLength = zip.readUInt16LE(cursor + 28)
    const extraLength = zip.readUInt16LE(cursor + 30)
    const commentLength = zip.readUInt16LE(cursor + 32)
    const localHeaderOffset = zip.readUInt32LE(cursor + 42)
    const nameStart = cursor + CENTRAL_DIRECTORY_HEADER_SIZE
    const nameEnd = nameStart + nameLength
    if (nameEnd > zip.length) return null

    const name = zip.toString('utf8', nameStart, nameEnd)
    if (name === wantedPath) {
      return readLocalEntry(zip, localHeaderOffset, method, compressedSize)
    }

    cursor = nameEnd + extraLength + commentLength
  }

  return null
}

function readLocalEntry(
  zip: Buffer,
  localHeaderOffset: number,
  method: number,
  compressedSize: number,
): Buffer | null {
  if (
    localHeaderOffset + LOCAL_FILE_HEADER_SIZE > zip.length ||
    zip.readUInt32LE(localHeaderOffset) !== LOCAL_FILE_SIGNATURE
  ) {
    return null
  }

  const nameLength = zip.readUInt16LE(localHeaderOffset + 26)
  const extraLength = zip.readUInt16LE(localHeaderOffset + 28)
  const dataStart =
    localHeaderOffset + LOCAL_FILE_HEADER_SIZE + nameLength + extraLength
  const dataEnd = dataStart + compressedSize
  if (dataEnd > zip.length) return null

  const data = zip.subarray(dataStart, dataEnd)
  if (method === STORED_METHOD) return Buffer.from(data)
  if (method === DEFLATE_METHOD) return inflateRawSync(data)
  return null
}

export type VsixIdentity = {
  id: string
  publisher: string
  version: string
}

function readAttribute(attributes: string, name: string): string | null {
  const match = attributes.match(
    new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]+)"|'([^']+)')`, 'i'),
  )
  return match?.[1] ?? match?.[2] ?? null
}

export function parseVsixManifestIdentity(
  manifest: string,
): VsixIdentity | null {
  // Stay inside the `<Identity ...>` element and accept both quote styles and
  // optional whitespace around `=`, matching valid XML attribute syntax.
  const identity = manifest.match(/<Identity\b([^>]*)>/i)
  if (!identity) return null
  const attributes = identity[1]!
  const id = readAttribute(attributes, 'Id')
  const publisher = readAttribute(attributes, 'Publisher')
  const version = readAttribute(attributes, 'Version')
  if (!id || !publisher || !version) return null
  return { id, publisher, version }
}

export function parseVsixManifestVersion(manifest: string): string | null {
  return parseVsixManifestIdentity(manifest)?.version ?? null
}

export function readVsixIdentity(vsixPath: string): VsixIdentity | null {
  try {
    const zip = readFileSync(vsixPath)
    const manifest = readZipEntry(zip, MANIFEST_PATH)
    if (!manifest) return null
    return parseVsixManifestIdentity(manifest.toString('utf8'))
  } catch {
    return null
  }
}

export function readVsixVersion(vsixPath: string): string | null {
  return readVsixIdentity(vsixPath)?.version ?? null
}
