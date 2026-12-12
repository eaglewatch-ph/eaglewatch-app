// Pure helpers behind scripts/heavy-benchmark.mjs (the machine benchmark for the
// heavy-check queue's costFor numbers). No real benchmark runs here.
import { describe, it, expect, vi } from 'vitest'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import {
  aggregateRuns,
  collectTree,
  createRunController,
  failedSample,
  fitVitestMem,
  machineQuiet,
  parsePs,
  runSteps,
  sampleTree,
  suggestCost,
  summarise,
  takeSample,
  waitForQuiet,
} from '../lib/heavy-benchmark.mjs'
import { costFor } from '../lib/heavy-slots.mjs'

// pid ppid rss(KB) pcpu
const PS = `
    1     0   1000   0.0
  100     1   2048  10.0
  101   100  10240  50.5
  102   101  20480 100.0
  103   100   1024   0.5
  200     1  99999  80.0
  201   200   5000  20.0
`

describe('parsePs', () => {
  it('parses pid, ppid, rss (KB) and pcpu', () => {
    const rows = parsePs(PS)
    expect(rows).toHaveLength(7)
    expect(rows[2]).toEqual({ pid: 101, ppid: 100, rssKb: 10240, pcpu: 50.5 })
  })

  it('tolerates garbage, blank, partial and negative lines', () => {
    const rows = parsePs('\n  \nPID PPID RSS %CPU\n12 1 100\n12 1 100 5.0 extra\nabc 1 100 5.0\n-3 1 100 5.0\n13 1 100 -1.0\n14 1 200 2.5\n')
    expect(rows).toEqual([{ pid: 14, ppid: 1, rssKb: 200, pcpu: 2.5 }])
  })

  it('handles empty and non-string input', () => {
    expect(parsePs('')).toEqual([])
    expect(parsePs(undefined as unknown as string)).toEqual([])
  })
})

describe('collectTree', () => {
  const rows = parsePs(PS)

  it('returns the root plus all nested descendants, excluding unrelated processes', () => {
    expect(collectTree(rows, 100).map((r) => r.pid).sort()).toEqual([100, 101, 102, 103])
  })

  it('a leaf is its own tree', () => {
    expect(collectTree(rows, 102).map((r) => r.pid)).toEqual([102])
  })

  it('a missing root (already exited) gives an empty tree', () => {
    expect(collectTree(rows, 999)).toEqual([])
  })

  it('survives a ppid cycle and a self-parent', () => {
    const cyc = parsePs('10 11 1 1.0\n11 10 1 1.0\n12 12 1 1.0\n')
    expect(collectTree(cyc, 10).map((r) => r.pid).sort()).toEqual([10, 11])
    expect(collectTree(cyc, 12).map((r) => r.pid)).toEqual([12])
  })
})

describe('sampleTree', () => {
  it('sums RSS KB to MB and pcpu to cores over the tree only', () => {
    const s = sampleTree(parsePs(PS), 100, 1234)
    expect(s.t).toBe(1234)
    expect(s.procs).toBe(4)
    expect(s.memMb).toBeCloseTo((2048 + 10240 + 20480 + 1024) / 1024, 6)
    expect(s.cores).toBeCloseTo((10 + 50.5 + 100 + 0.5) / 100, 6)
  })

  it('is zero for a vanished root', () => {
    expect(sampleTree(parsePs(PS), 999)).toEqual({ t: 0, memMb: 0, cores: 0, procs: 0 })
  })
})

describe('summarise', () => {
  const samples = [
    { t: 0, memMb: 100, cores: 0.5, procs: 1 },
    { t: 250, memMb: 900, cores: 2.5, procs: 3 },
    { t: 500, memMb: 400, cores: 1.0, procs: 2 },
    { t: 750, memMb: 300, cores: 1.0, procs: 2 },
  ]

  it('finds the peaks, the mean cores and the sample span', () => {
    expect(summarise(samples)).toEqual({ peakMemMb: 900, peakCores: 2.5, avgCores: 1.25, wallMs: 750, samples: 4, failedSamples: 0, incomplete: false })
  })

  it('prefers a measured wall time', () => {
    expect(summarise(samples, { wallMs: 1000 }).wallMs).toBe(1000)
  })

  it('an empty run is all zeros and flagged incomplete (no samples is not a measurement)', () => {
    expect(summarise([])).toEqual({ peakMemMb: 0, peakCores: 0, avgCores: 0, wallMs: 0, samples: 0, failedSamples: 0, incomplete: true })
  })

  it('counts failed samples, flags the run incomplete and keeps them out of the averages', () => {
    const s = summarise([samples[0], failedSample(100), samples[1]])
    expect(s.samples).toBe(3)
    expect(s.failedSamples).toBe(1)
    expect(s.incomplete).toBe(true)
    expect(s.peakMemMb).toBe(900)
    expect(s.avgCores).toBe(1.5) // (0.5 + 2.5) / 2, not / 3
  })

  it('a run where every sample failed has no numbers to trust', () => {
    const s = summarise([failedSample(0), failedSample(250)])
    expect(s).toMatchObject({ peakMemMb: 0, samples: 2, failedSamples: 2, incomplete: true })
  })
})

describe('takeSample', () => {
  it('a failed ps (null rows) is a failed sample, not a zero reading', () => {
    expect(takeSample(null, 100, 5)).toEqual({ t: 5, memMb: 0, cores: 0, procs: 0, failed: true })
  })

  it('a root missing from ps output while the check still runs is a failure', () => {
    expect(takeSample(parsePs(PS), 999, 5)?.failed).toBe(true)
    expect(takeSample([], 100, 5)?.failed).toBe(true)
  })

  it('a root missing after the check exited is expected: no sample at all', () => {
    expect(takeSample(parsePs(PS), 999, 5, { running: false })).toBeNull()
  })

  it('a present root gives the normal tree sample', () => {
    const s = takeSample(parsePs(PS), 100, 7)
    expect(s?.failed).toBeUndefined()
    expect(s?.procs).toBe(4)
  })
})

describe('aggregateRuns', () => {
  it('takes the worst peaks and the mean of averages and wall time', () => {
    const agg = aggregateRuns([
      { peakMemMb: 1000, peakCores: 1, avgCores: 1, wallMs: 10_000 },
      { peakMemMb: 1400, peakCores: 3, avgCores: 2, wallMs: 20_000 },
    ])
    expect(agg).toMatchObject({ peakMemMb: 1400, peakCores: 3, avgCores: 1.5, wallMs: 15_000 })
  })

  it('sums sample counts and is incomplete if ANY run was', () => {
    const ok = summarise([{ t: 0, memMb: 100, cores: 1, procs: 1 }, { t: 250, memMb: 200, cores: 1, procs: 1 }])
    const bad = summarise([{ t: 0, memMb: 100, cores: 1, procs: 1 }, failedSample(250)])
    expect(aggregateRuns([ok, ok])).toMatchObject({ samples: 4, failedSamples: 0, incomplete: false })
    expect(aggregateRuns([ok, bad])).toMatchObject({ samples: 4, failedSamples: 1, incomplete: true })
  })

  it('no runs gives zeros', () => {
    expect(aggregateRuns([]).peakMemMb).toBe(0)
    expect(aggregateRuns([]).incomplete).toBe(true)
  })
})

describe('suggestCost (single-process checks)', () => {
  it('multiplies by the headroom and rounds memory UP to the next 250 MB', () => {
    // 4000 * 1.15 = 4600 -> 4750
    expect(suggestCost('tsc', { peakMemMb: 4000, avgCores: 1.2 }).memMb).toBe(4750)
    // 1000 * 1.15 = 1150 -> 1250
    expect(suggestCost('eslint', { peakMemMb: 1000, avgCores: 1 }).memMb).toBe(1250)
  })

  it('honours a custom headroom (a value exactly on a 250 boundary stays)', () => {
    expect(suggestCost('eslint', { peakMemMb: 1500, avgCores: 1 }, { headroom: 1 }).memMb).toBe(1500)
    expect(suggestCost('eslint', { peakMemMb: 1501, avgCores: 1 }, { headroom: 1 }).memMb).toBe(1750)
    expect(suggestCost('tsc', { peakMemMb: 4000, avgCores: 1 }, { headroom: 1 }).memMb).toBe(4000)
    expect(suggestCost('tsc', { peakMemMb: 4001, avgCores: 1 }, { headroom: 1 }).memMb).toBe(4250)
  })

  it('cores = max(1, round(avgCores))', () => {
    expect(suggestCost('build', { peakMemMb: 3000, avgCores: 3.6 }).cores).toBe(4)
    expect(suggestCost('build', { peakMemMb: 3000, avgCores: 3.4 }).cores).toBe(3)
    expect(suggestCost('tsc', { peakMemMb: 3000, avgCores: 0.2 }).cores).toBe(1)
    expect(suggestCost('tsc', { peakMemMb: 3000, avgCores: 0 }).cores).toBe(1)
  })

  // Measured 2026-12-10 (TS 7, `--checkers 1`, cold): 5,172 MiB peak, 2.0 cores. The 6000/2 reservation is that measurement x 1.15
  // rounded up; if the rule or the constant drifts apart, the benchmark's "suggested" column stops agreeing with the queue.
  it('tsc7: the measured TS 7 peak (5,172 MiB, 2.0 cores) suggests exactly the reservation costFor holds', () => {
    const s = suggestCost('tsc7', { peakMemMb: 5172, avgCores: 2.0 })
    expect({ memMb: s.memMb, cores: s.cores }).toEqual(costFor('tsc7'))
    expect(s.current).toEqual(costFor('tsc7'))
  })

  it('returns the current costFor next to the suggestion', () => {
    expect(suggestCost('tsc', { peakMemMb: 3000, avgCores: 1 }).current).toEqual(costFor('tsc'))
    expect(suggestCost('build', { peakMemMb: 3000, avgCores: 1 }).current).toEqual(costFor('build'))
  })
})

describe('suggestCost withholds incomplete measurements (never 0 MB)', () => {
  const failedRun = summarise([failedSample(0), failedSample(250), failedSample(500)])
  const partial = summarise([{ t: 0, memMb: 800, cores: 1, procs: 1 }, failedSample(250)])

  it('all samples failed: withheld with the count, no memMb / cores', () => {
    const s = suggestCost('tsc', failedRun)
    expect(s.memMb).toBeNull()
    expect(s.cores).toBeNull()
    expect(s.withheld).toBe('n/a: 3 of 3 samples failed')
    expect(s.current).toEqual(costFor('tsc'))
  })

  it('some samples failed: withheld even though a peak exists', () => {
    const s = suggestCost('eslint', partial)
    expect(s.memMb).toBeNull()
    expect(s.withheld).toBe('n/a: 1 of 2 samples failed')
  })

  it('an empty summary and a bare zero peak are withheld too', () => {
    expect(suggestCost('build', summarise([])).withheld).toBe('n/a: no samples taken')
    expect(suggestCost('build', { peakMemMb: 0, avgCores: 0 }).memMb).toBeNull()
    expect(suggestCost('build', { peakMemMb: NaN, avgCores: 1 }).memMb).toBeNull()
  })

  it('a complete measurement carries no withheld flag', () => {
    const good = summarise([{ t: 0, memMb: 1000, cores: 1, procs: 1 }])
    const s = suggestCost('tsc', good)
    expect(s.withheld).toBeUndefined()
    expect(s.memMb).toBe(1250)
  })

  it('vitest: any incomplete run withholds the whole fit', () => {
    const s = suggestCost('vitest', [
      { ...summarise([{ t: 0, memMb: 2200, cores: 1, procs: 1 }]), workers: 2 },
      { ...partial, workers: 4 },
    ])
    expect(s.memMb).toBeNull()
    expect(s.base).toBeNull()
    expect(s.perWorker).toBeNull()
    expect(s.withheld).toBe('n/a: 1 of 2 samples failed')
  })

  it('vitest: a single failed run is withheld, not suggested as 0 MB', () => {
    expect(suggestCost('vitest', [{ ...failedRun, workers: 4 }]).memMb).toBeNull()
  })
})

describe('suggestCost (vitest)', () => {
  it('fits base + perWorker from two worker counts, each x headroom, rounded UP to 50 MB', () => {
    // peaks: 2 workers 2200, 4 workers 3400 -> slope 600, base 1000
    const s = suggestCost('vitest', [
      { workers: 2, peakMemMb: 2200 },
      { workers: 4, peakMemMb: 3400 },
    ])
    // 1000 * 1.15 = 1150 -> 1150; 600 * 1.15 = 690 -> 700
    expect(s.base).toBe(1150)
    expect(s.perWorker).toBe(700)
    expect(s.workers).toBe(4)
    expect(s.memMb).toBe(1150 + 700 * 4)
    expect(s.cores).toBe(5)
  })

  it('rounds up to the next 50 MB', () => {
    const s = suggestCost('vitest', [
      { workers: 2, peakMemMb: 1700 },
      { workers: 4, peakMemMb: 2500 },
    ], { headroom: 1 })
    // slope 400, base 900: already multiples of 50 stay put
    expect(s.base).toBe(900)
    expect(s.perWorker).toBe(400)
    const t = suggestCost('vitest', [
      { workers: 2, peakMemMb: 1721 },
      { workers: 4, peakMemMb: 2521 },
    ], { headroom: 1 })
    expect(t.base).toBe(950) // 921 -> 950
    expect(t.perWorker).toBe(400)
  })

  it('compares with the current base and per-worker', () => {
    const s = suggestCost('vitest', [
      { workers: 2, peakMemMb: 2200 },
      { workers: 4, peakMemMb: 3400 },
    ])
    expect(s.current.base).toBe(1550)
    expect(s.current.perWorker).toBe(1250)
    expect(s.current.memMb).toBe(costFor('vitest', 4).memMb)
    expect(s.current.cores).toBe(5)
  })

  it('fits more than two points by least squares', () => {
    const f = fitVitestMem([
      { workers: 1, peakMemMb: 1500 },
      { workers: 2, peakMemMb: 2100 },
      { workers: 3, peakMemMb: 2700 },
    ])
    expect(f?.perWorker).toBeCloseTo(600, 6)
    expect(f?.base).toBeCloseTo(900, 6)
  })

  it('clamps a noisy negative slope or intercept at 0', () => {
    expect(fitVitestMem([{ workers: 2, peakMemMb: 3000 }, { workers: 4, peakMemMb: 2000 }])).toEqual({ base: 2500, perWorker: 0 })
    const f = fitVitestMem([{ workers: 2, peakMemMb: 100 }, { workers: 4, peakMemMb: 900 }])
    expect(f).toEqual({ base: 0, perWorker: 400 })
  })

  it('with a single worker count there is no fit: peak x headroom up to 250, base null', () => {
    const s = suggestCost('vitest', [{ workers: 4, peakMemMb: 3000 }])
    expect(s.base).toBeNull()
    expect(s.perWorker).toBeNull()
    expect(s.memMb).toBe(3500) // 3450 -> 3500
    expect(s.cores).toBe(5)
  })


  it('never suggests less than a measured peak x headroom (decreasing peaks clamp the slope to 0)', () => {
    const runs = [
      { workers: 2, peakMemMb: 3000 },
      { workers: 4, peakMemMb: 2000 },
    ]
    const s = suggestCost('vitest', runs)
    // the plain fit gives base 2900 / perWorker 0 -> 2900 MB, below the measured 3000 MB x 1.15
    for (const r of runs) {
      expect((s.base as number) + (s.perWorker as number) * r.workers).toBeGreaterThanOrEqual(r.peakMemMb * 1.15)
    }
    expect(s.perWorker).toBe(0)
    expect(s.base).toBe(3450)
    expect(s.memMb).toBe(3450)
  })

  it('covers every measured run for increasing, flat, decreasing, noisy and single-count point sets', () => {
    const sets: { workers: number, peakMemMb: number }[][] = [
      [{ workers: 2, peakMemMb: 2200 }, { workers: 4, peakMemMb: 3400 }],
      [{ workers: 2, peakMemMb: 2500 }, { workers: 4, peakMemMb: 2500 }],
      [{ workers: 2, peakMemMb: 3000 }, { workers: 4, peakMemMb: 2000 }],
      [{ workers: 1, peakMemMb: 1500 }, { workers: 2, peakMemMb: 4100 }, { workers: 4, peakMemMb: 4300 }, { workers: 8, peakMemMb: 4000 }],
      [{ workers: 2, peakMemMb: 100 }, { workers: 4, peakMemMb: 900 }],
      [{ workers: 4, peakMemMb: 3000 }],
    ]
    for (const headroom of [1, 1.15, 1.5]) {
      for (const runs of sets) {
        const s = suggestCost('vitest', runs, { headroom })
        for (const r of runs) {
          const covered = s.base == null
            ? (s.memMb as number)
            : s.base + (s.perWorker as number) * r.workers
          expect(covered).toBeGreaterThanOrEqual(r.peakMemMb * headroom)
        }
        // the headline memMb is the cost at the largest worker count
        const top = Math.max(...runs.map((r) => r.workers))
        expect(s.memMb).toBe(s.base == null ? s.memMb : s.base + (s.perWorker as number) * top)
      }
    }
  })

  it('needs at least one run', () => {
    expect(() => suggestCost('vitest', [])).toThrow(/at least one/)
  })
})

describe('machineQuiet', () => {
  it('is ok at or below cores x maxLoadPerCore (1-minute load)', () => {
    expect(machineQuiet({ loadavg: [3.5, 9, 9], cores: 14 }).ok).toBe(true)
    expect(machineQuiet({ loadavg: [0.1, 5, 5], cores: 4 }).ok).toBe(true)
  })

  it('is not ok above it and says why, with the numbers', () => {
    const q = machineQuiet({ loadavg: [9.91, 19, 23], cores: 14 })
    expect(q.ok).toBe(false)
    expect(q.reason).toContain('9.91')
    expect(q.reason).toContain('3.50')
  })

  it('honours maxLoadPerCore', () => {
    expect(machineQuiet({ loadavg: [6, 0, 0], cores: 14, maxLoadPerCore: 0.5 }).ok).toBe(true)
    expect(machineQuiet({ loadavg: [8, 0, 0], cores: 14, maxLoadPerCore: 0.5 }).ok).toBe(false)
  })

  it('refuses on unreadable input rather than assuming quiet', () => {
    expect(machineQuiet({ loadavg: [], cores: 14 }).ok).toBe(false)
    expect(machineQuiet({ loadavg: [NaN], cores: 14 }).ok).toBe(false)
    expect(machineQuiet({ loadavg: [0], cores: 0 }).ok).toBe(false)
  })
})

describe('waitForQuiet', () => {
  const clock = () => {
    let t = 0
    return { now: () => t, sleep: async (ms: number) => { t += ms } }
  }

  it('returns at once when already quiet', async () => {
    const { now, sleep } = clock()
    const r = await waitForQuiet({ check: () => ({ ok: true, reason: 'q' }), sleep, now, timeoutMs: 60_000 })
    expect(r).toEqual({ ok: true, reason: 'q', waitedMs: 0 })
  })

  it('waits, reporting what it waits on, until the machine settles', async () => {
    const { now, sleep } = clock()
    const seen: string[] = []
    let n = 0
    const r = await waitForQuiet({
      check: () => (++n >= 3 ? { ok: true, reason: 'q' } : { ok: false, reason: `busy ${n}` }),
      sleep, now, timeoutMs: 60_000, pollMs: 1000,
      onWait: (reason) => seen.push(reason),
    })
    expect(r.ok).toBe(true)
    expect(r.waitedMs).toBe(2000)
    expect(seen).toEqual(['busy 1', 'busy 2'])
  })

  it('gives up after the timeout', async () => {
    const { now, sleep } = clock()
    const r = await waitForQuiet({ check: () => ({ ok: false, reason: 'busy' }), sleep, now, timeoutMs: 5000, pollMs: 2000 })
    expect(r.ok).toBe(false)
    expect(r.reason).toBe('busy')
    expect(r.waitedMs).toBeGreaterThanOrEqual(5000)
  })
})

describe('waitForQuiet cancellation', () => {
  it('stops waiting as soon as it is cancelled', async () => {
    let cancelled = false
    let t = 0
    const r = await waitForQuiet({
      check: () => ({ ok: false, reason: 'busy' }),
      sleep: async (ms: number) => { t += ms; cancelled = true },
      now: () => t,
      timeoutMs: 60_000,
      isCancelled: () => cancelled,
    })
    expect(r).toMatchObject({ ok: false, cancelled: true })
  })
})

describe('createRunController (SIGINT / SIGTERM)', () => {
  const SIGINT = 2
  const SIGTERM = 15
  const setup = () => {
    const kills: [number, string][] = []
    const exits: number[] = []
    const timers: { fn: () => void; ms: number; cleared: boolean }[] = []
    const c = createRunController({
      kill: (g, sig) => kills.push([g, sig]),
      exit: (code) => exits.push(code),
      setTimer: (fn, ms) => { const h = { fn, ms, cleared: false }; timers.push(h); return h },
      clearTimer: (h) => { (h as { cleared: boolean }).cleared = true },
      termGraceMs: 3000,
    })
    return { c, kills, exits, timers }
  }

  it('cancel SIGTERMs the running group, then waits for it to go before exiting 128 + n', () => {
    const { c, kills, exits, timers } = setup()
    c.track(100)
    c.cancel(SIGINT)
    expect(c.cancelled).toBe(true)
    expect(kills).toEqual([[100, 'SIGTERM']])
    expect(exits).toEqual([]) // still waiting for the group
    c.groupGone(100)
    expect(exits).toEqual([130])
    expect(timers[0].cleared).toBe(true) // the SIGKILL fallback is cancelled
  })

  it('the SIGKILL fallback kills the ORIGINAL group, even if a later launch overwrote the tracked one', () => {
    const { c, kills, exits, timers } = setup()
    c.track(100)
    c.cancel(SIGTERM)
    c.track(200) // what the old shared-variable bug allowed: a new check started after the signal
    expect(timers[0].ms).toBe(3000)
    timers[0].fn()
    expect(kills).toEqual([[100, 'SIGTERM'], [100, 'SIGKILL']])
    expect(exits).toEqual([143])
  })

  it('with nothing running it leaves at once with 128 + n', () => {
    const { c, kills, exits, timers } = setup()
    c.cancel(SIGTERM)
    expect(kills).toEqual([])
    expect(timers).toHaveLength(0)
    expect(exits).toEqual([143])
  })

  it('a second signal SIGKILLs the group immediately and leaves', () => {
    const { c, kills, exits, timers } = setup()
    c.track(100)
    c.cancel(SIGINT)
    c.cancel(SIGINT)
    expect(kills).toEqual([[100, 'SIGTERM'], [100, 'SIGKILL']])
    expect(exits).toEqual([130])
    expect(timers[0].cleared).toBe(true)
  })

  it('a finished run that is not the cancelled group does not trigger the exit', () => {
    const { c, exits } = setup()
    c.track(100)
    c.cancel(SIGINT)
    c.groupGone(999)
    expect(exits).toEqual([])
  })

  it('refuses to launch after cancel, allows it before', () => {
    const { c } = setup()
    expect(() => c.assertCanLaunch()).not.toThrow()
    c.track(100)
    c.cancel(SIGINT)
    expect(() => c.assertCanLaunch()).toThrow(/cancelled/)
  })
})

describe('runSteps (no launch after cancel)', () => {
  it('runs every step when never cancelled', async () => {
    const c = createRunController({ kill: vi.fn(), exit: vi.fn() })
    const ran: number[] = []
    const r = await runSteps([1, 2, 3], c, async (n) => { ran.push(n) })
    expect(ran).toEqual([1, 2, 3])
    expect(r.cancelled).toBe(false)
  })

  it('a signal during step 1 means step 2 never launches; the exit code is 128 + n and the kill hits group 100', async () => {
    const kills: [number, string][] = []
    const exits: number[] = []
    const timers: (() => void)[] = []
    const c = createRunController({
      kill: (g, sig) => kills.push([g, sig]),
      exit: (code) => exits.push(code),
      setTimer: (fn) => { timers.push(fn); return timers.length },
      clearTimer: () => {},
    })
    const launched: number[] = []
    const r = await runSteps([1, 2], c, async (n) => {
      launched.push(n)
      c.track(100 * n)
      if (n === 1) c.cancel(15) // SIGTERM arrives while check 1 runs
      // check 1 exits; the controller's exit is a no-op here, so the loop would carry on if it could
      c.groupGone(100 * n)
    })
    expect(launched).toEqual([1])
    expect(r.cancelled).toBe(true)
    expect(kills).toEqual([[100, 'SIGTERM']])
    expect(exits).toEqual([143])
  })
})

describe('heavy-benchmark CLI', () => {
  const CLI = path.resolve('scripts/heavy-benchmark.mjs')

  it('--help prints usage and exits 0 without measuring anything', () => {
    const r = spawnSync(process.execPath, [CLI, '--help'], { encoding: 'utf8' })
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('usage: node scripts/heavy-benchmark.mjs')
    expect(r.stdout).toContain('--vitest-workers')
  })

  it('rejects an unknown kind with exit 2', () => {
    const r = spawnSync(process.execPath, [CLI, '--kinds', 'nope'], { encoding: 'utf8' })
    expect(r.status).toBe(2)
    expect(r.stderr).toContain('unknown kind')
  })
})
