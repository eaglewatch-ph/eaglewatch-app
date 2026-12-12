import { describe, it, expect } from 'vitest'
import {
  annotation,
  countRestarts,
  devServerVerdict,
  heapLimitMB,
  parseSamples,
} from '../lib/dev-server-memory.mjs'

// The restart line is real: Playwright's [WebServer] prefix plus Next 15.5.15's
// ANSI-coloured warning, from e2e run 37435394746 (2026-10-06), which logged it
// four times.
const RESTART_LINE =
  '[WebServer]  \u001b[33m\u001b[1m⚠\u001b[22m\u001b[39m Server is approaching the used memory threshold, restarting...'

const SUITE_LOG = [
  '[WebServer]    ▲ Next.js 15.5.15 (Turbopack)',
  '[WebServer]  ✓ Ready in 2.1s',
  RESTART_LINE,
  '[WebServer]    ▲ Next.js 15.5.15 (Turbopack)',
  RESTART_LINE,
  '  90 passed (25.1m)',
].join('\n')

const SAMPLES = [
  't=08:22:00 mem_total_kb=8126464 mem_avail_kb=4194304 swap_total_kb=4194300 swap_free_kb=4194300 next_rss_kb=1048576',
  't=08:22:10 mem_total_kb=8126464 mem_avail_kb=1048576 swap_total_kb=4194300 swap_free_kb=3145724 next_rss_kb=3145728',
  't=08:22:20 mem_total_kb=8126464 mem_avail_kb=2097152 swap_total_kb=4194300 swap_free_kb=4194300 next_rss_kb=2097152',
  't=08:22:3', // sampler killed mid-write
].join('\n')

describe('countRestarts', () => {
  it('counts every restart warning through the [WebServer] prefix and ANSI codes', () => {
    expect(countRestarts(SUITE_LOG)).toBe(2)
  })
  it('is 0 for a clean run', () => {
    expect(countRestarts('[WebServer]  ✓ Ready in 2.1s\n  90 passed (25.1m)')).toBe(0)
  })
  it('is stable across calls (the global regex keeps no state between them)', () => {
    expect(countRestarts(RESTART_LINE)).toBe(1)
    expect(countRestarts(RESTART_LINE)).toBe(1)
  })
})

describe('heapLimitMB', () => {
  it('reads --max-old-space-size among other options', () => {
    expect(heapLimitMB('--enable-source-maps --max-old-space-size=6144')).toBe(6144)
  })
  it('is null when unset', () => {
    expect(heapLimitMB(undefined)).toBeNull()
    expect(heapLimitMB('--enable-source-maps')).toBeNull()
  })
})

describe('parseSamples', () => {
  it('folds samples into the low-water free RAM and the peaks', () => {
    expect(parseSamples(SAMPLES)).toEqual({
      samples: 3,
      totalMB: 7936,
      minAvailMB: 1024,
      peakSwapMB: 1024,
      peakNextRssMB: 3072,
    })
  })
  it('is all-null for no samples', () => {
    expect(parseSamples('')).toEqual({
      samples: 0,
      totalMB: null,
      minAvailMB: null,
      peakSwapMB: null,
      peakNextRssMB: null,
    })
  })
})

describe('devServerVerdict', () => {
  it('warns on any restart, naming the limit', () => {
    const v = devServerVerdict({ log: SUITE_LOG, nodeOptions: '--max-old-space-size=6144' })
    expect(v.level).toBe('warning')
    expect(v.message).toContain('restarted 2 times with a 6144 MB heap')
    expect(v.summary).toBe('dev server: 2 memory restarts · heap limit 6144 MB ⚠️')
  })
  it("says so when the heap is next dev's default", () => {
    const v = devServerVerdict({ log: RESTART_LINE })
    expect(v.message).toContain("restarted 1 time with next dev's default heap")
    expect(v.summary).toBe('dev server: 1 memory restart · default heap ⚠️')
  })
  it('is ok with no restarts and roomy memory, and the summary carries the peaks', () => {
    const roomy = 't=1 mem_total_kb=8126464 mem_avail_kb=2097152 swap_total_kb=4194300 swap_free_kb=4194300 next_rss_kb=3145728'
    const v = devServerVerdict({ log: '90 passed', samples: roomy, nodeOptions: '--max-old-space-size=6144' })
    expect(v.level).toBe('ok')
    expect(v.summary).toBe(
      'dev server: 0 memory restarts · heap limit 6144 MB · peak next-server RSS 3072 MB · min free RAM 2048 of 7936 MB · peak swap 0 MB',
    )
  })
  it('warns when free RAM fell below 10% even without a restart (heap too big for the runner)', () => {
    const tight = 't=1 mem_total_kb=8126464 mem_avail_kb=524288 swap_total_kb=4194300 swap_free_kb=2097148 next_rss_kb=5242880'
    const v = devServerVerdict({ log: '90 passed', samples: tight, nodeOptions: '--max-old-space-size=6144' })
    expect(v.level).toBe('warning')
    expect(v.title).toBe('e2e runner low on memory')
    expect(v.message).toContain('512 MB of 7936 MB')
    expect(v.message).toContain('2048 MB swapped')
  })
  it('a restart outranks low memory (the restart is what sinks tests)', () => {
    const tight = 't=1 mem_total_kb=8126464 mem_avail_kb=524288'
    expect(devServerVerdict({ log: RESTART_LINE, samples: tight }).title).toBe('e2e dev server restarted')
  })
})

describe('devServerVerdict on a production server (E2E_SERVER=start)', () => {
  const roomy = 't=1 mem_total_kb=8126464 mem_avail_kb=4043776 swap_total_kb=4194300 swap_free_kb=3800000 next_rss_kb=910336'
  it('names the production server and drops the next dev heap wording', () => {
    const v = devServerVerdict({ log: '112 passed', samples: roomy, server: 'start' })
    expect(v.level).toBe('ok')
    expect(v.summary).toBe(
      'app server (next start): 0 memory restarts · peak next-server RSS 889 MB · min free RAM 3949 of 7936 MB · peak swap 385 MB',
    )
  })
  it('still shows an explicit heap limit', () => {
    const v = devServerVerdict({ log: '', server: 'start', nodeOptions: '--max-old-space-size=4096' })
    expect(v.summary).toBe('app server (next start): 0 memory restarts · heap limit 4096 MB')
  })
  it('a restart warning names next start, not next dev', () => {
    const v = devServerVerdict({ log: RESTART_LINE, server: 'start' })
    expect(v.title).toBe('e2e app server restarted')
    expect(v.message.startsWith('next start restarted 1 time')).toBe(true)
    expect(v.message).not.toContain('next dev')
  })
  it('low-memory warning names the app server', () => {
    const tight = 't=1 mem_total_kb=8126464 mem_avail_kb=524288'
    const v = devServerVerdict({ log: '', samples: tight, server: 'start' })
    expect(v.title).toBe('e2e runner low on memory')
    expect(v.message).toContain('The app server shares the runner')
  })
})

describe('annotation', () => {
  it('is empty for ok', () => {
    expect(annotation(devServerVerdict({ log: '' }))).toBe('')
  })
  it('escapes the title and message for a workflow command', () => {
    const cmd = annotation(devServerVerdict({ log: RESTART_LINE, nodeOptions: '--max-old-space-size=6144' }))
    expect(cmd.startsWith('::warning title=e2e dev server restarted::')).toBe(true)
    expect(cmd).not.toContain('\n')
  })
})
