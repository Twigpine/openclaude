import { afterEach, beforeEach, expect, mock, test } from 'bun:test'
import axios from 'axios'
import { mkdtemp, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  acquireSharedMutationLock,
  releaseSharedMutationLock,
} from '../../../test/sharedMutationLock.js'
import {
  downloadFile,
  listFilesCreatedAfter,
  uploadFile,
} from '../filesApi.js'

const originalAxiosGet = axios.get
const originalAxiosPost = axios.post

beforeEach(async () => {
  await acquireSharedMutationLock('services/api/test/filesApi.test.ts')
})

afterEach(() => {
  try {
    axios.get = originalAxiosGet
    axios.post = originalAxiosPost
  } finally {
    releaseSharedMutationLock()
  }
})

const config = {
  oauthToken: 'test-token',
  baseUrl: 'https://files.example.test',
  sessionId: 'test-session',
}

test('download fails once on a non-retryable client status', async () => {
  const get = mock(async () => ({ status: 400, data: new ArrayBuffer(0) }))
  axios.get = get as typeof axios.get

  await expect(downloadFile('file-1', config)).rejects.toThrow('status 400')
  expect(get).toHaveBeenCalledTimes(1)
})

test('upload fails once on a non-retryable client status', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'openclaude-files-api-'))
  try {
    const filePath = join(directory, 'source.txt')
    await writeFile(filePath, 'test upload')
    const post = mock(async () => ({ status: 422, data: {} }))
    axios.post = post as typeof axios.post

    const result = await uploadFile(filePath, 'source.txt', config)

    expect(result.success).toBe(false)
    if (result.success) {
      throw new Error('Expected the upload to fail')
    }
    expect(result.error).toContain('422')
    expect(post).toHaveBeenCalledTimes(1)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('file listing fails once on a non-retryable client status', async () => {
  const get = mock(async () => ({ status: 400, data: {} }))
  axios.get = get as typeof axios.get

  await expect(listFilesCreatedAfter('2026-01-01T00:00:00Z', config)).rejects.toThrow(
    'status 400',
  )
  expect(get).toHaveBeenCalledTimes(1)
})

test.each([408, 429])('download retries HTTP %s responses', async status => {
  let attempt = 0
  const get = mock(async () => {
    attempt++
    return {
      status: attempt === 1 ? status : 200,
      data: new ArrayBuffer(0),
    }
  })
  axios.get = get as typeof axios.get

  await expect(downloadFile('file-1', config)).resolves.toEqual(Buffer.alloc(0))
  expect(get).toHaveBeenCalledTimes(2)
})
