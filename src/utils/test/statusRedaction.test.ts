import { homedir } from 'os'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'

import {
  acquireSharedMutationLock,
  releaseSharedMutationLock,
} from '../../test/sharedMutationLock.js'
import { redactPathForStatus } from '../redaction.js'

describe('redactPathForStatus', () => {
  let originalHome: string | undefined
  let originalUserProfile: string | undefined
  const realHomeDir = homedir()

  beforeEach(async () => {
    await acquireSharedMutationLock('utils/statusRedaction.test.ts')
    originalHome = process.env.HOME
    originalUserProfile = process.env.USERPROFILE
    process.env.HOME = realHomeDir
  })

  afterEach(() => {
    try {
      if (originalHome === undefined) {
        delete process.env.HOME
      } else {
        process.env.HOME = originalHome
      }
      if (originalUserProfile === undefined) {
        delete process.env.USERPROFILE
      } else {
        process.env.USERPROFILE = originalUserProfile
      }
    } finally {
      releaseSharedMutationLock()
    }
  })

  test('shortens home directory paths to ~', () => {
    process.env.HOME = realHomeDir
    const result = redactPathForStatus(`${realHomeDir}/secrets/client.key`)
    expect(result).toBe('~/secrets/client.key')
    expect(result).not.toContain(realHomeDir)
  })

  test('handles the home directory exactly', () => {
    process.env.HOME = realHomeDir
    expect(redactPathForStatus(realHomeDir)).toBe('~')
  })

  test('redacts via USERPROFILE when HOME does not match (Windows-style)', () => {
    // Simulate a Windows path where HOME is unset/irrelevant but
    // USERPROFILE points at the profile dir. On a POSIX test host
    // os.homedir() returns the POSIX home and would mask this case,
    // so unset HOME to prove USERPROFILE is consulted independently.
    const fakeProfile = 'C:\\Users\\bob'
    delete process.env.HOME
    process.env.USERPROFILE = fakeProfile
    const result = redactPathForStatus(`${fakeProfile}\\secrets\\client.key`)
    expect(result).toBe('~\\secrets\\client.key')
    expect(result).not.toContain('bob')
  })

  test('redacts Windows home paths when path casing differs', () => {
    const fakeProfile = 'C:\\Users\\Bob'
    delete process.env.HOME
    process.env.USERPROFILE = fakeProfile
    const result = redactPathForStatus('c:\\users\\bob\\secrets\\client.key')
    expect(result).toBe('~\\secrets\\client.key')
    expect(result.toLowerCase()).not.toContain('bob')
  })

  test('falls back to os.homedir() when HOME and USERPROFILE are unset', () => {
    // Container/sandbox scenario: no env hints, rely on the OS passwd db.
    delete process.env.HOME
    delete process.env.USERPROFILE
    const osHome = homedir()
    // Skip on hosts where os.homedir() is '/' (filtered out by the helper).
    if (!osHome || osHome === '/') return
    const result = redactPathForStatus(`${osHome}/.config/client.key`)
    expect(result).toBe('~/.config/client.key')
    expect(result).not.toContain(osHome)
  })

  test('does not redact a path that merely contains "home" as a segment', () => {
    expect(redactPathForStatus('/opt/home/backup/ca.crt')).toBe(
      '/opt/home/backup/ca.crt',
    )
  })

  test('does not redact a sibling directory whose name shares a home prefix', () => {
    const fakeHome = '/home/alice'
    delete process.env.USERPROFILE
    process.env.HOME = fakeHome
    expect(redactPathForStatus('/home/alice2/project')).toBe(
      '/home/alice2/project',
    )
    expect(redactPathForStatus('/home/alice.bak/file')).toBe(
      '/home/alice.bak/file',
    )
    expect(redactPathForStatus('/home/alice/project')).toBe(
      '~/project',
    )
  })

  test('leaves non-home absolute paths unchanged', () => {
    expect(redactPathForStatus('/etc/ssl/certs/ca-certificates.crt')).toBe(
      '/etc/ssl/certs/ca-certificates.crt',
    )
  })

  test('returns empty string as-is', () => {
    expect(redactPathForStatus('')).toBe('')
  })
})
