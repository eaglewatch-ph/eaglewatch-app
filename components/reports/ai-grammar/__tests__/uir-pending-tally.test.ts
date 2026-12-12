import { describe, it, expect, vi, beforeEach } from 'vitest'

const fetchCounts = vi.hoisted(() => vi.fn())
vi.mock('../grammar-fetch', () => ({ fetchGrammarPendingCounts: (...a: unknown[]) => fetchCounts(...a) }))

import { chunkIds, tallyUirPending, sharePendingText, rowNudgeText, nudgeTextWithFields, bulkNudgeText, NUDGE_MAX_IDS } from '../uir-pending-tally'

const ids = (n: number, from = 0) => Array.from({ length: n }, (_, i) => `id-${from + i}`)
/** Server answers: id-0..: 2 suggestions on every 10th id, nothing elsewhere. */
const answer = (chunk: string[]) => ({ ok: true as const, data: Object.fromEntries(chunk.filter((x) => Number(x.slice(3)) % 10 === 0).map((x) => [x, 2])) })

beforeEach(() => { fetchCounts.mockReset(); fetchCounts.mockImplementation(async (_k: string, chunk: string[]) => answer(chunk)) })

describe('chunkIds', () => {
  it('splits into chunks of at most 50', () => {
    expect(chunkIds(ids(120)).map((c) => c.length)).toEqual([50, 50, 20])
    expect(chunkIds([])).toEqual([])
  })
})

describe('tallyUirPending', () => {
  it('120 ids ⇒ exactly three calls of ≤ 50 ids, kind uir; sums suggestions and UIRs', async () => {
    const t = await tallyUirPending(ids(120))
    expect(fetchCounts).toHaveBeenCalledTimes(3)
    for (const call of fetchCounts.mock.calls) { expect(call[0]).toBe('uir'); expect(call[1].length).toBeLessThanOrEqual(50) }
    expect(t).toEqual({ suggestions: 24, withSuggestions: 12, covered: 120, requested: 120, complete: true })
  })
  it('duplicate ids are counted once', async () => {
    const t = await tallyUirPending(['id-0', 'id-0', 'id-1'])
    expect(t.requested).toBe(2)
    expect(t.suggestions).toBe(2)
  })
  it('a rejected chunk is not covered ⇒ incomplete, the other chunks still count', async () => {
    fetchCounts.mockImplementationOnce(async (_k: string, c: string[]) => answer(c)).mockRejectedValueOnce(new Error('net'))
    const t = await tallyUirPending(ids(100))
    expect(t).toMatchObject({ covered: 50, requested: 100, complete: false, withSuggestions: 5 })
  })
  it('a server {error} reply is not covered', async () => {
    fetchCounts.mockResolvedValueOnce({ error: 'nope' })
    expect(await tallyUirPending(ids(10))).toMatchObject({ covered: 0, complete: false, suggestions: 0 })
  })
  it('never throws, even when every call rejects', async () => {
    fetchCounts.mockRejectedValue(new Error('down'))
    await expect(tallyUirPending(ids(60))).resolves.toMatchObject({ covered: 0, complete: false })
  })
  it('a hung call is aborted by the timeout and the tally comes back incomplete', async () => {
    fetchCounts.mockImplementation((_k: string, _c: string[], signal?: AbortSignal) =>
      new Promise((_res, rej) => signal?.addEventListener('abort', () => rej(new Error('aborted')))))
    const t = await tallyUirPending(ids(10), { timeoutMs: 30 })
    expect(t).toMatchObject({ covered: 0, complete: false })
  }, 2000)
  it(`more than ${NUDGE_MAX_IDS} ids ⇒ only the first ${NUDGE_MAX_IDS} are asked, and it is incomplete`, async () => {
    const t = await tallyUirPending(ids(250))
    expect(fetchCounts.mock.calls.reduce((n, c) => n + c[1].length, 0)).toBe(NUDGE_MAX_IDS)
    expect(t).toMatchObject({ requested: 250, covered: NUDGE_MAX_IDS, complete: false })
  })
  it('no ids ⇒ no call, complete', async () => {
    expect(await tallyUirPending([])).toEqual({ suggestions: 0, withSuggestions: 0, covered: 0, requested: 0, complete: true })
    expect(fetchCounts).not.toHaveBeenCalled()
  })
})

describe('nudge text', () => {
  it('row: singular / plural', () => {
    expect(rowNudgeText(1)).toBe("1 AI grammar suggestion on this UIR hasn't been reviewed — continue anyway?")
    expect(rowNudgeText(3)).toBe("3 AI grammar suggestions on this UIR haven't been reviewed — continue anyway?")
  })
  // MUTATION: build the list from the raw field keys instead of NARRATIVE_FIELD_LABELS -> the exact-string tests go red.
  describe('nudgeTextWithFields', () => {
    it('names the fields, in order, plural', () => {
      expect(nudgeTextWithFields(2, ['what_text', 'actions_taken'])).toBe("2 AI grammar suggestions on WHAT and Actions Taken haven't been reviewed — continue anyway?")
    })
    it('singular count, one field', () => {
      expect(nudgeTextWithFields(1, ['what_text'])).toBe("1 AI grammar suggestion on WHAT hasn't been reviewed — continue anyway?")
    })
    it('three fields read "A, B and C"', () => {
      expect(nudgeTextWithFields(3, ['who_text', 'what_text', 'how_text'])).toBe("3 AI grammar suggestions on WHO, WHAT and HOW haven't been reviewed — continue anyway?")
    })
    it('empty fields ⇒ exactly the rowNudgeText wording', () => {
      expect(nudgeTextWithFields(2, [])).toBe(rowNudgeText(2))
      expect(nudgeTextWithFields(1, [])).toBe(rowNudgeText(1))
    })
    it('duplicate fields collapse', () => {
      expect(nudgeTextWithFields(2, ['what_text', 'what_text', 'how_text'])).toBe("2 AI grammar suggestions on WHAT and HOW haven't been reviewed — continue anyway?")
    })
    it('an unknown field key falls back to the old wording, never "undefined"', () => {
      const t = nudgeTextWithFields(2, ['what_text', 'bogus_text' as never])
      expect(t).toBe(rowNudgeText(2))
      expect(t).not.toContain('undefined')
    })
  })
  it('bulk: exact when complete, "At least" when not', () => {
    const base = { suggestions: 9, covered: 5, requested: 5 }
    expect(bulkNudgeText({ ...base, withSuggestions: 5, complete: true }, 5)).toBe("5 of the 5 selected UIRs still have AI suggestions you haven't reviewed.")
    expect(bulkNudgeText({ ...base, withSuggestions: 1, complete: true }, 8)).toBe("1 of the 8 selected UIRs still has AI suggestions you haven't reviewed.")
    expect(bulkNudgeText({ ...base, withSuggestions: 2, complete: false }, 8)).toBe("At least 2 of the 8 selected UIRs still have AI suggestions you haven't reviewed (some could not be checked).")
  })
})

describe('tallyUirPending — external abort (share dialog close)', () => {
  // MUTATION: ignore opts.signal -> the call stays pending after the caller aborts -> red (times out).
  it('aborting the caller signal aborts the in-flight chunk and the tally comes back incomplete', async () => {
    fetchCounts.mockImplementation((_k: string, _c: string[], signal?: AbortSignal) =>
      new Promise((_res, rej) => signal?.addEventListener('abort', () => rej(new Error('aborted')))))
    const ctl = new AbortController()
    const p = tallyUirPending(ids(3), { timeoutMs: 60_000, signal: ctl.signal })
    ctl.abort()
    expect(await p).toMatchObject({ covered: 0, complete: false })
  }, 2000)
  it('an already-aborted signal asks nothing', async () => {
    const ctl = new AbortController(); ctl.abort()
    expect(await tallyUirPending(ids(3), { signal: ctl.signal })).toMatchObject({ covered: 0, complete: false })
    expect(fetchCounts).not.toHaveBeenCalled()
  })
})

describe('sharePendingText', () => {
  it('plural and singular, with the share reassurance', () => {
    expect(sharePendingText(2)).toBe("2 AI grammar suggestions on this UIR haven't been reviewed yet. You can still share the link.")
    expect(sharePendingText(1)).toBe("1 AI grammar suggestion on this UIR hasn't been reviewed yet. You can still share the link.")
  })
})
