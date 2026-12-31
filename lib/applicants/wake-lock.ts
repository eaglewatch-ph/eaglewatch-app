// lib/applicants/wake-lock.ts
//
// Keeps the screen on where the browser can. The browser drops the lock when the page is hidden, so it is taken again
// each time the page is shown. Returns the function that gives it up.

export function keepScreenAwake(): () => void {
  if (typeof navigator === 'undefined' || !('wakeLock' in navigator)) return () => {}
  let lock: WakeLockSentinel | null = null
  let stopped = false

  const release = (held: WakeLockSentinel | null) => void held?.release().catch(() => {})

  const take = async () => {
    if (stopped || document.hidden) return
    try {
      const next = await navigator.wakeLock.request('screen')
      if (stopped) return release(next)
      release(lock)
      lock = next
    } catch {
      // Refused (low battery, not allowed): the screen may sleep, which the page survives.
    }
  }

  const onVisible = () => void take()
  document.addEventListener('visibilitychange', onVisible)
  void take()

  return () => {
    stopped = true
    document.removeEventListener('visibilitychange', onVisible)
    release(lock)
  }
}
