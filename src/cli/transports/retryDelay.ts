export function computeExponentialRetryDelay(
  failures: number,
  baseDelayMs: number,
  maxDelayMs: number,
  jitterMs: number,
): number {
  const exponential = Math.min(
    baseDelayMs * 2 ** (failures - 1),
    maxDelayMs,
  )
  return exponential + Math.random() * jitterMs
}
