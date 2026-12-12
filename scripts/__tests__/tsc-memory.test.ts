import { describe, it, expect } from 'vitest'
import { annotation, classifyParity, heapLimitMB, isHeapOOM, memoryVerdict, parseMemAvailableKb, parseMemoryUsedMB, parseTimeV } from '../lib/tsc-memory.mjs'

// The two log shapes below are real: a `tsc --noEmit --diagnostics` tail from
// 2026-10-06, and the OOM tail of run 37293914087 (2026-10-05).

const DIAG_TAIL = [
  'Files:              8226',
  'Lines:           1241355',
  'Memory used:    3014066K',
  'I/O read:          1.70s',
  'Total time:       43.35s',
].join('\n')

const OOM_TAIL = [
  '[2086:0xc5720a0]   143139 ms: Mark-Compact 4037.2 (4130.1) -> 4022.0 (4130.9) MB, 2502.05 / 0.00 ms  (average mu = 0.069, current mu = 0.030) allocation failure; scavenge might not succeed',
  'FATAL ERROR: Ineffective mark-compacts near heap limit Allocation failed - JavaScript heap out of memory',
].join('\n')

const LIMIT_6144 = '--max-old-space-size=6144'

describe('parseMemoryUsedMB', () => {
  it('reads the KiB figure as MB', () => {
    expect(parseMemoryUsedMB(DIAG_TAIL)).toBe(2943)
  })
  it('is null when tsc never printed it (OOM, or no --diagnostics)', () => {
    expect(parseMemoryUsedMB(OOM_TAIL)).toBeNull()
    expect(parseMemoryUsedMB('')).toBeNull()
  })
  it('does not read a type error that merely mentions the words', () => {
    expect(parseMemoryUsedMB("lib/x.ts(1,1): error TS2322: 'Memory used: 5K' is not assignable")).toBeNull()
  })
})

describe('heapLimitMB', () => {
  it('reads --max-old-space-size among other options', () => {
    expect(heapLimitMB(`--enable-source-maps ${LIMIT_6144}`)).toBe(6144)
  })
  it('is null when unset', () => {
    expect(heapLimitMB(undefined)).toBeNull()
    expect(heapLimitMB('--enable-source-maps')).toBeNull()
  })
})

describe('isHeapOOM', () => {
  it('recognises the OOM by message or by exit 134', () => {
    expect(isHeapOOM(OOM_TAIL, 1)).toBe(true)
    expect(isHeapOOM('', 134)).toBe(true)
  })
  it('CONTROL: a plain type-error failure is not an OOM', () => {
    expect(isHeapOOM('lib/x.ts(1,1): error TS2322: nope', 2)).toBe(false)
  })
})

describe('memoryVerdict', () => {
  const at = (mb: number) => `Memory used:    ${mb * 1024}K`

  it('ok well under the limit, with the figure in the summary', () => {
    const v = memoryVerdict({ log: DIAG_TAIL, exitCode: 0, nodeOptions: LIMIT_6144 })
    expect(v.level).toBe('ok')
    expect(v.summary).toBe('tsc heap: 2943 MB of 6144 MB (48%)')
  })

  it('warns at the 80% line and not one MB before it', () => {
    // 0.8 × 6144 = 4915.2
    expect(memoryVerdict({ log: at(4915), exitCode: 0, nodeOptions: LIMIT_6144 }).level).toBe('ok')
    expect(memoryVerdict({ log: at(4916), exitCode: 0, nodeOptions: LIMIT_6144 }).level).toBe('warning')
  })

  it('the warning names the setting to change', () => {
    const v = memoryVerdict({ log: at(5500), exitCode: 0, nodeOptions: LIMIT_6144 })
    expect(v.message).toContain('.github/workflows/checks.yml')
    expect(v.summary).toContain('5500 MB of 6144 MB (90%)')
  })

  it('still reports the heap on a type-error failure (exit 2)', () => {
    expect(memoryVerdict({ log: `${at(5500)}`, exitCode: 2, nodeOptions: LIMIT_6144 }).level).toBe('warning')
  })

  it('errors on an OOM and says it is not a type error', () => {
    const v = memoryVerdict({ log: OOM_TAIL, exitCode: 134, nodeOptions: LIMIT_6144 })
    expect(v.level).toBe('error')
    expect(v.message).toContain('NOT a type error')
    expect(v.message).toContain('6144 MB')
  })

  it('reports without judging when no limit is set', () => {
    const v = memoryVerdict({ log: DIAG_TAIL, exitCode: 0, nodeOptions: undefined })
    expect(v.level).toBe('ok')
    expect(v.summary).toContain('no explicit limit')
  })
})

describe('annotation', () => {
  it('is empty for ok', () => {
    expect(annotation(memoryVerdict({ log: DIAG_TAIL, exitCode: 0, nodeOptions: LIMIT_6144 }))).toBe('')
  })
  it('emits a well-formed workflow command, escaping the title', () => {
    const cmd = annotation({ level: 'warning', title: 'a: b, c', message: '50% full\nnext', summary: '' })
    expect(cmd).toBe('::warning title=a%3A b%2C c::50%25 full%0Anext')
  })
})

// ── TS 7 (#2992): the report reads RSS and runner headroom, and never calls a silent or killed run healthy ───────────────────
// A real `/usr/bin/time -v` tail (GNU time on the runner image) and a /proc/meminfo line.
const TIME_V = [
  '\tCommand being timed: "npm run typecheck -- --diagnostics"',
  '\tPercent of CPU this job got: 187%',
  '\tElapsed (wall clock) time (h:mm:ss or m:ss): 0:31.42',
  '\tMaximum resident set size (kbytes): 5301236',
  '\tExit status: 0',
].join('\n')
const mb = (n: number) => n * 1024
const TS7_SUMMARY = `Memory used:    4523282K\nTotal time:       23.340s`

describe('parseTimeV / parseMemAvailableKb', () => {
  it('read peak RSS, wall and CPU share from a real time -v tail; null fields when absent', () => {
    expect(parseTimeV(TIME_V)).toEqual({ peakRssKb: 5301236, cpuPercent: 187, wallSec: 31.42 })
    expect(parseTimeV('\tElapsed (wall clock) time (h:mm:ss or m:ss): 1:02:03')).toMatchObject({ wallSec: 3723 })
    expect(parseTimeV('')).toEqual({ peakRssKb: null, cpuPercent: null, wallSec: null })
  })
  it('parseMemAvailableKb reads the meminfo line', () => {
    expect(parseMemAvailableKb('MemTotal:  8000000 kB\nMemAvailable:    7123456 kB\n')).toBe(7123456)
    expect(parseMemAvailableKb('')).toBeNull()
  })
})

describe('memoryVerdict ladder (TS 7)', () => {
  const ts7 = (extra: Partial<Parameters<typeof memoryVerdict>[0]>) => memoryVerdict({ log: TS7_SUMMARY, exitCode: 0, compiler: 'ts7', ...extra })

  // Catches: a healthy-looking "Memory used" hiding a run that left the runner almost no memory.
  it('ok with 2,300 MB of estimated headroom; warns with 1,200 MB (the diagnostic alone looked fine in both)', () => {
    const ok = ts7({ telemetry: { peakRssKb: mb(5200), memAvailableAtStartKb: mb(7500) } })
    expect(ok.level).toBe('ok')
    expect(ok.summary).toContain('estimated headroom 2300 MB')
    const warn = ts7({ telemetry: { peakRssKb: mb(5200), memAvailableAtStartKb: mb(6400) } })
    expect(warn.level).toBe('warning')
    expect(warn.summary).toContain('estimated headroom 1200 MB')
  })

  // Catches: an OOM-killed compiler reported ok (exit 137 prints nothing).
  it('exit 137 with an empty log is an error naming SIGKILL and out-of-memory suspect', () => {
    const v = ts7({ log: '', exitCode: 137 })
    expect(v.level).toBe('error')
    expect(v.message).toMatch(/SIGKILL/)
    expect(v.message).toMatch(/out-of-memory SUSPECT/)
  })

  it('exit 1 with no `error TS` line and no summary is "unknown, possibly killed" (npm can turn a signal into exit 1)', () => {
    const v = ts7({ log: '> npm run typecheck\n', exitCode: 1 })
    expect(v.level).toBe('warning')
    expect(v.message).toMatch(/possibly killed/)
  })

  it('exit 0 with no telemetry at all is a warning, never ok', () => {
    expect(ts7({ log: '' }).level).toBe('warning')
    expect(memoryVerdict({ log: '', exitCode: 0, compiler: 'ts5', nodeOptions: LIMIT_6144 }).level).toBe('warning')
  })

  // Catches (R1-S3): a TS 7 run whose GNU time output is missing falling through to the TS 5.9 heap maths and telling the owner to raise
  // --max-old-space-size (a V8 flag the Go compiler ignores) while the runner headroom is really unknown.
  it('ts7 with a summary but no RSS reports its own count, says headroom is unknown and never gives V8 heap advice', () => {
    for (const nodeOptions of [undefined, LIMIT_6144]) {
      const v = ts7({ nodeOptions, telemetry: null })
      expect(v.level).toBe('warning')
      expect(v.summary).toMatch(/headroom unknown/)
      expect(v.summary).toContain('4417 MB')
      expect(v.summary + v.message).not.toMatch(/max-old-space-size|heap/i)
    }
  })

  // CONTROL: the killed-run rules must not swallow an ordinary type-error failure (TS 7 exits 1, TS 5.9 exits 2 on type errors).
  it('CONTROL: a type-error failure (error TS lines + summary, exit 1 or 2) with good telemetry is ok, not "killed"', () => {
    for (const exitCode of [1, 2]) {
      const v = ts7({ log: `lib/x.ts(1,1): error TS2322: nope\n${TS7_SUMMARY}`, exitCode, telemetry: { peakRssKb: mb(5200), memAvailableAtStartKb: mb(7500) } })
      expect(v.level, `exit ${exitCode}`).toBe('ok')
      expect(v.title).not.toMatch(/killed|stopped/)
    }
  })

  it('ts5 keeps the heap-percentage logic and gains the RSS in its summary', () => {
    const v = memoryVerdict({ log: DIAG_TAIL, exitCode: 0, nodeOptions: LIMIT_6144, compiler: 'ts5', telemetry: { peakRssKb: mb(3500), memAvailableAtStartKb: null } })
    expect(v.level).toBe('ok')
    expect(v.summary).toBe('tsc heap: 2943 MB of 6144 MB (48%), peak RSS 3500 MB')
  })
})

// The nightly TS 5.9 parity sample must open the broken-main issue ONLY for a real TS 5.9 diagnostic that TS 7 missed.
describe('classifyParity', () => {
  const v = (log: string, exitCode: number, versionOk = true) => classifyParity({ log, exitCode, versionOk })
  it('a TS 5.9 type error is the only MISMATCH (fails the leg); exit 0 is clean', () => {
    expect(v('lib/x.ts(1,1): error TS2322: nope\nTotal time: 60s', 2)).toMatchObject({ marker: 'TS5-PARITY completed:MISMATCH', fail: true })
    expect(v('Total time: 60s', 0)).toMatchObject({ marker: 'TS5-PARITY completed:clean', fail: false })
  })
  // Catches (R1-B4): the TS 5.9 sample killed by `timeout` (exit 124) reported as an OOM ("no longer fits") or as a mismatch.
  it('exit 124 (the sample hit its time limit) is not-completed:timeout, never a mismatch or an OOM', () => {
    expect(v('', 124)).toMatchObject({ marker: 'TS5-PARITY not-completed:timeout', fail: false })
    expect(v('lib/x.ts(1,1): error TS2322: nope\n', 124)).toMatchObject({ marker: 'TS5-PARITY not-completed:timeout', fail: false })
  })
  // Catches (R1-S2): an empty or truncated log with exit 0 counted as one of the two completed samples the removal rule waits for.
  it('exit 0 without the diagnostics summary is not a completed sample', () => {
    for (const log of ['', 'some npm banner\n']) expect(v(log, 0)).toMatchObject({ marker: 'TS5-PARITY not-completed:other', fail: false })
  })
  it('an OOM, a kill and a missing install are reported and never a mismatch', () => {
    for (const r of [v(OOM_TAIL, 134), v('', 137), v('', 1), v('', 2, false)]) expect(r.fail).toBe(false)
    expect(v(OOM_TAIL, 134).marker).toBe('TS5-PARITY not-completed:oom')
    expect(v(OOM_TAIL, 134).warn).toMatch(/no longer fits/)
    expect(v('', 2, false).marker).toBe('TS5-PARITY not-completed:install')
  })
})
