import { acquireEnvMutex, releaseEnvMutex } from '../entrypoints/sdk/shared.js'

export async function acquireSharedMutationLock(
  scope: string,
  timeoutMs = 5 * 60 * 1000,
): Promise<void> {
  const result = await acquireEnvMutex({ timeoutMs })
  if (!result.acquired) {
    throw new Error(
      `Timed out after ${timeoutMs}ms acquiring shared test mutation lock for ${scope}`,
    )
  }
}

export function releaseSharedMutationLock(): void {
  releaseEnvMutex()
}
