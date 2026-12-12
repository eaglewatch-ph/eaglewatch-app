// Clock-offset shim: a setup file of BOTH Vitest projects (see vitest.config.ts) that, when
// VITEST_CLOCK_OFFSET_DAYS is a non-zero integer, runs the suite with the wall clock N days ahead.
//
// WHY: a "time-bomb" test hard-codes a date (`const TODAY = '2026-11-06'`) without pinning the clock and passes
// only until the real calendar passes it — StatsFilterBar.all / CiStatsFilterBar.all failed main's nightly every
// night from 2026-11-07 (#1739). Nothing warned a week earlier. .github/workflows/time-bomb.yml runs the unit
// suite with VITEST_CLOCK_OFFSET_DAYS=7, so such a test goes red a week BEFORE it breaks main's own nightly.
//
// WHAT SHIFTS: only the two ways code asks "what time is it" — `new Date()` with NO arguments and `Date.now()`
// (and the string form of a bare `Date()` call). Every other form passes straight through to the real Date:
// `new Date(x)`, `new Date(y, m, d …)`, `Date.UTC`, `Date.parse`, prototype methods, `instanceof Date`,
// subclassing. A Proxy rather than `class extends Date` so that `Date()` called as a plain function keeps working.
//
// WITH SPIES: a test that pins the clock with `vi.spyOn(Date, 'now').mockReturnValue(x)` keeps its pinned value for `Date.now()`.
//
// WITH FAKE TIMERS: `vi.useFakeTimers()` replaces the Date global outright and `vi.setSystemTime()` sets its time,
// so a test that pins the clock keeps its pinned time (that is the fix for a time-bomb). `vi.useRealTimers()` puts
// back whatever Date was installed when fake timers started, i.e. the shifted one.
//
// TWO KINDS OF RED under the offset: (1) a real hard-coded date → pin the clock in the test (vi.useFakeTimers({ toFake: ['Date'] })
// + vi.setSystemTime). (2) a false alarm — the test compares this process's shifted clock with a source the shim cannot move (a
// child process, the database's now(), a file mtime) → compare against realWallClockNow() below instead of Date.now().
//
// UNSET / 0 / INVALID: exact no-op — the Date global is not touched, so a normal run is byte-for-byte unaffected.
// Only a plain integer counts ('7', '-3'); '1.5', '7days', '1e3' and the like are ignored, never half-applied.

const DAY_MS = 86_400_000

/** The offset in whole days from an env value; 0 (= off) for anything that is not a non-zero plain integer. */
export function parseClockOffsetDays(raw: string | undefined): number {
  const trimmed = raw?.trim()
  if (!trimmed || !/^[+-]?\d+$/.test(trimmed)) return 0
  const days = Number(trimmed)
  return Number.isSafeInteger(days) ? days || 0 : 0
}

/**
 * Replaces globalThis.Date with the shifted one and returns a function that puts the previous Date back. A zero
 * offset installs nothing and returns a no-op. Exported for the shim's own tests; the setup file below calls it.
 */
export function installClockOffset(days: number): () => void {
  if (!days) return () => {}
  const RealDate = globalThis.Date
  const offsetMs = days * DAY_MS
  // The ORIGINAL clock read, kept apart from `RealDate.now` so a test's `vi.spyOn(Date, 'now')` (which lands on RealDate.now,
  // below) cannot feed back into `new Date()`: natively, spying Date.now never moved `new Date()` either.
  const originalNow = RealDate.now
  const realNow = RealDate.now.bind(RealDate)
  const shiftedNow = () => realNow() + offsetMs

  const ShiftedDate = new Proxy(RealDate, {
    // `new Date()` with no arguments only. `new Date(undefined)` has one argument and stays an Invalid Date.
    construct(target, args, newTarget) {
      return Reflect.construct(target, args.length === 0 ? [shiftedNow()] : args, newTarget)
    },
    // `Date()` without `new` returns the current time as a string.
    apply() {
      return new RealDate(shiftedNow()).toString()
    },
    // `Date.now` is the shifted clock UNLESS a test replaced it: `vi.spyOn(Date, 'now')` / `mockReturnValue` writes through the
    // proxy onto the real Date, and must win (ClockSkewBanner, sentry-lazy and dq-notify pin the clock that way); restoring the
    // spy puts the original back and the shifted clock returns.
    get(target, prop) {
      if (prop === 'now' && target.now === originalNow) return shiftedNow
      return Reflect.get(target, prop, target)
    },
  })

  globalThis.Date = ShiftedDate
  return () => {
    globalThis.Date = RealDate
  }
}

/**
 * The real wall clock in ms, the offset taken back out. For the rare test that compares against ANOTHER PROCESS (a spawned
 * script reads the real clock; this process's Date is shifted). Assumes Date.now is not mocked.
 */
export function realWallClockNow(): number {
  return Date.now() - parseClockOffsetDays(process.env.VITEST_CLOCK_OFFSET_DAYS) * DAY_MS
}

installClockOffset(parseClockOffsetDays(process.env.VITEST_CLOCK_OFFSET_DAYS))
