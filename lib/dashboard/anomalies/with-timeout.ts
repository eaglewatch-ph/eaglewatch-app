export class TimeoutError extends Error {}

/** Race `work` against a timer. The work itself cannot be cancelled and keeps running in the background; this only
 *  bounds how long the CALLER waits. The timer is always cleared. */
export async function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new TimeoutError(`timed out after ${ms}ms`)), ms)
  })
  try {
    return await Promise.race([work, timeout])
  } finally {
    clearTimeout(timer)
  }
}
