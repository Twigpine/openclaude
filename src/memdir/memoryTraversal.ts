/**
 * Traversal rules for the memory directory, shared by every walker that
 * decides which files count as memories (memoryScan.ts for the selector and
 * extraction manifest, vectorIndex.ts for the search index). Keeping the
 * rules here stops the walkers from disagreeing about what a memory is.
 */

import type { Dirent } from 'fs'

/**
 * Number of directory levels that are read, counting the memory root as
 * level 0. With 3, `a/b/note.md` is a memory and `a/b/c/note.md` is not.
 */
export const MEMORY_MAX_DEPTH = 3

/** Dot-directories that hold memories; every other dot-directory is skipped. */
const MEMORY_DOT_DIRECTORIES: ReadonlySet<string> = new Set(['.facts'])

export type MemoryDirEntry = Pick<
  Dirent,
  'name' | 'isFile' | 'isDirectory' | 'isSymbolicLink'
>

export type MemoryEntryKind = 'memory-file' | 'directory' | 'skip'

/**
 * Classify one directory entry found in a directory at `parentDepth`
 * (the memory root is depth 0).
 *
 * - Symlinks are never followed or read, for files and directories alike: a
 *   link can point outside the memory root and pull outside content into the
 *   prompt.
 * - Directories are entered only while within MEMORY_MAX_DEPTH, and
 *   dot-directories only when listed in MEMORY_DOT_DIRECTORIES.
 * - Memory files are regular `.md` files, except MEMORY.md (the index, loaded
 *   separately) and dot-files.
 */
export function classifyMemoryEntry(
  entry: MemoryDirEntry,
  parentDepth: number,
): MemoryEntryKind {
  if (entry.isSymbolicLink()) return 'skip'

  if (entry.isDirectory()) {
    if (parentDepth + 1 >= MEMORY_MAX_DEPTH) return 'skip'
    if (entry.name.startsWith('.') && !MEMORY_DOT_DIRECTORIES.has(entry.name)) {
      return 'skip'
    }
    return 'directory'
  }

  if (
    entry.isFile() &&
    entry.name.endsWith('.md') &&
    entry.name !== 'MEMORY.md' &&
    !entry.name.startsWith('.')
  ) {
    return 'memory-file'
  }

  return 'skip'
}
