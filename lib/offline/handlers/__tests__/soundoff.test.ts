import { describe, it, expect, vi } from 'vitest'
import { alreadyFiledNote, makeSoundoffHandler } from '../soundoff'
import type { QueueItem } from '../../queue'
import { ACCOUNT_UNREAD_BODY } from '@/lib/auth/account-gate'
import { ONE_DAY_OFF_MESSAGE } from '@/lib/soundoff/day-off-rule'
import { settledEndMessage, settledPeriodMessage } from '@/lib/sa-payroll/soundoff-guard-errors'

function item(partial: Partial<QueueItem> = {}): QueueItem {
  return {
    id: 'i1', v: 1, formId: 'sa-soundoff', userId: 'u1', clientSubmissionId: 'cs1',
    kind: 'formdata', payload: [['type', 'start']],
    doneUrls: [{ field: 'photo_url', multiple: false, urls: [] }], pendingPhotos: [],
    status: 'pending', attempts: 0, savedAt: 0, label: 'x', ...partial,
  }
}

describe('makeSoundoffHandler', () => {
  it('maps { ok:true } (guard-soundoff client success) to ok', async () => {
    const h = makeSoundoffHandler(vi.fn(async () => ({ ok: true as const })))
    expect(await h(item(), {})).toEqual({ ok: true })
  })
  // #761. Catches: the server not knowing a queued sound-off is from an earlier day, so it records it on the day it arrives.
  it('tells the server how long ago the entry was saved, afresh on the confirm re-submit', async () => {
    vi.useFakeTimers({ now: 10_000_000 })
    try {
      const sent: unknown[] = []
      const submit = vi.fn(async (_prev: object, fd: FormData) => {
        sent.push(fd.get('saved_ms_ago'))
        vi.setSystemTime(10_005_000) // the first answer took 5 s
        return sent.length === 1 ? { quick_restart: {} } : { ok: true as const }
      })
      await makeSoundoffHandler(submit)(item({ savedAt: 4_000_000 }), {})
      expect(sent).toEqual(['6000000', '6005000'])
      // A clock moved back since saving: the negative age goes as it is, so the server can tell (never clamped to "just saved").
      await makeSoundoffHandler(submit)(item({ savedAt: 17_205_000 }), {})
      expect(sent.at(-1)).toEqual('-7200000')
    } finally { vi.useRealTimers() }
  })
  // #761. Catches: a row whose clock once went back sent with an age that looks valid again, so its Start is filed on a day
  // nobody can tell, or its End closes a duty filed after it with no proof that the duty is its own (#789).
  it('sends "clock moved back" once it was seen, on the confirm re-submit and for an End too', async () => {
    vi.useFakeTimers({ now: 10_000_000 })
    try {
      const ages: unknown[] = []
      const submit = vi.fn(async (_prev: object, fd: FormData) => {
        ages.push(fd.get('saved_ms_ago'))
        vi.setSystemTime(20_000_000) // the clock is put right while the first answer is on its way
        return ages.length === 1 ? { quick_restart: {} } : { ok: true as const }
      })
      const h = makeSoundoffHandler(submit)
      await h(item({ savedAt: 17_205_000, payload: [['entry_type', 'start']] }), {})
      expect(ages).toEqual(['-7205000', '-60001'])
      for (const payload of [[['type', 'start']], [['type', 'day_off']], [['type', 'end']], [['entry_type', 'end']]]) {
        await h(item({ savedAt: 4_000_000, clockWentBack: true, payload: payload as Array<[string, string]> }), {})
      }
      expect(ages.slice(2)).toEqual(['-60001', '-60001', '-60001', '-60001'])
    } finally { vi.useRealTimers() }
  })
  // #761. Catches: a retry saying "not recorded" (for good) while the first request is still saving it.
  it('a late refusal waits and checks again after a recent attempt, and is final otherwise', async () => {
    const refusal = 'This Start of Duty was saved yesterday, so it was not recorded.'
    const h = makeSoundoffHandler(vi.fn(async () => ({ error: refusal, late: true as const })))
    expect(await h(item({ attempts: 1, lastAttemptAt: Date.now() - 60_000 }), {})).toEqual({
      ok: false, transient: true, retryAfterMs: 300_000,
      error: 'Checking whether this was already recorded. We will try again in a few minutes.',
    })
    const final = { ok: false, transient: false, error: refusal }
    expect(await h(item(), {})).toEqual(final)
    expect(await h(item({ attempts: 2, lastAttemptAt: Date.now() - 300_000 }), {})).toEqual(final)
  })
  // #761. Catches: a queued End refused as already ended showing only "Sound-off failed.".
  it('says the duty was already ended, and when', async () => {
    const h = makeSoundoffHandler(vi.fn(async () => ({ already_ended: { id: 'e', submitted_at: '2026-05-21T22:02:00Z', shift: 'NS' } })))
    const res = await h(item({ payload: [['entry_type', 'end']] }), {})
    expect(res).toMatchObject({ ok: false, transient: false })
    expect((res as { error: string }).error).toMatch(/already ended on May 22, 2026,? 6:02\s?AM/)
  })
  it('maps a thrown redirect to /login (signed out, nothing saved) to a transient failure, not ok (#2034)', async () => {
    const h = makeSoundoffHandler(vi.fn(async () => { throw { digest: 'NEXT_REDIRECT;replace;/login;307;' } }))
    expect(await h(item(), {})).toEqual({ ok: false, transient: true, error: 'Signed out — will retry after you sign in.' })
  })

  it('maps the action\'s signed-out Error and the middleware\'s 401 text to a transient failure (#2034)', async () => {
    for (const thrown of [Object.assign(new Error('x'), { digest: 'EW_SIGNED_OUT' }), new Error('You are signed out. Sign in again, then try again.')]) {
      const h = makeSoundoffHandler(vi.fn(async () => { throw thrown }))
      expect(await h(item(), {})).toEqual({ ok: false, transient: true, error: 'Signed out — will retry after you sign in.' })
    }
  })

  // #716: a send refused because of the account stays queued, on the first dispatch and on a confirm re-submit.
  it('an account-gate answer keeps the item queued with its reason, on the confirm re-submit too', async () => {
    const queued = { ok: false, transient: true, error: 'Could not check your account just now.', retryAfterMs: 60_000 }
    const first = makeSoundoffHandler(vi.fn(async () => { throw new Error(ACCOUNT_UNREAD_BODY) }))
    expect(await first(item(), {})).toEqual(queued)
    for (const prompt of [{ quick_restart: {} }, { micro_shift: {} }]) {
      const submit = vi.fn()
        .mockResolvedValueOnce(prompt)
        .mockRejectedValueOnce(new Error(ACCOUNT_UNREAD_BODY))
      expect(await makeSoundoffHandler(submit)(item(), {})).toEqual(queued)
      expect(submit).toHaveBeenCalledTimes(2)
    }
  })

  // #2096: a "could not verify" result (failed employees read) carries retryAfter and stays queued; a plain error still fails for good.
  it('a result with retryAfter is transient (stays queued); a plain error is permanent', async () => {
    const retry = makeSoundoffHandler(vi.fn(async () => ({ error: 'Could not verify your access right now. Please try again.', retryAfter: 30 })))
    expect(await retry(item(), {})).toEqual({ ok: false, transient: true, error: 'Could not verify your access right now. Please try again.', retryAfterMs: 30_000 })
    const plain = makeSoundoffHandler(vi.fn(async () => ({ error: 'No employee record linked to your account. Ask an admin to link your account.' })))
    expect(await plain(item(), {})).toEqual({ ok: false, transient: false, error: 'No employee record linked to your account. Ask an admin to link your account.' })
  })
  // submitGuardSoundoff returns the raw rate-limit result ({ error: code, message, retryAfter }): it stays queued and the hub shows the message, not the code.
  it('a rate-limit result stays queued and shows its message, not the raw code', async () => {
    const message = "You're submitting too quickly. Try again in 40 seconds."
    const h = makeSoundoffHandler(vi.fn(async () => ({ error: 'rate_limit_exceeded', message, retryAfter: 40 })))
    expect(await h(item(), {})).toEqual({ ok: false, transient: true, error: message, retryAfterMs: 40_000, rateLimited: true })
  })
  // submitSASoundoff returns { error: <readable message>, retryAfter } on the cap: it stays queued and the hub shows that message.
  it('an sa-soundoff rate-limit result ({ error: message, retryAfter }) stays queued and shows its message', async () => {
    const error = "You're submitting too quickly. Try again in 40 seconds."
    const h = makeSoundoffHandler(vi.fn(async () => ({ error, retryAfter: 40 })))
    expect(await h(item({ formId: 'sa-soundoff' }), {})).toEqual({ ok: false, transient: true, error, retryAfterMs: 40_000 })
  })
  // #304. Catches: an SA's queued sound-offs all being sent into the same rate-limit refusal, because their refusal had no machine code and looked like "could not verify".
  it('an sa-soundoff result carrying the rate-limit code is flagged; the same shape without it (could not verify) is not', async () => {
    const error = "You're submitting too quickly. Try again in 40 seconds."
    const limited = makeSoundoffHandler(vi.fn(async () => ({ error, code: 'rate_limit_exceeded', retryAfter: 40 })))
    expect(await limited(item({ formId: 'sa-soundoff' }), {})).toEqual({ ok: false, transient: true, error, retryAfterMs: 40_000, rateLimited: true })
    const verify = makeSoundoffHandler(vi.fn(async () => ({ error: 'Could not verify your access right now. Please try again.', retryAfter: 30 })))
    expect(await verify(item({ formId: 'sa-soundoff' }), {})).not.toHaveProperty('rateLimited')
  })
  it('maps a thrown NEXT_REDIRECT (sa-soundoff) to ok', async () => {
    const h = makeSoundoffHandler(vi.fn(async () => { throw { digest: 'NEXT_REDIRECT' } }))
    expect(await h(item(), {})).toEqual({ ok: true })
  })
  it('treats { duplicate } as ok (the soundoff already exists) but carries a note, not a silent drop', async () => {
    const h = makeSoundoffHandler(vi.fn(async () => ({ duplicate: { id: 'd' } })))
    expect(await h(item(), {})).toEqual({ ok: true, note: 'Same sound-off was already filed — this copy was not sent again.' })
  })
  it('names the day for a replayed day-off that found one already filed (Manila date)', async () => {
    // 2026-05-21T21:49Z is 05:49 on May 22 in Manila — the note must say May 22.
    const dup = { id: 'd', type: 'day_off', shift: null, submitted_at: '2026-05-21T21:49:54Z' }
    const h = makeSoundoffHandler(vi.fn(async () => ({ duplicate: dup })))
    expect(await h(item({ formId: 'guard-soundoff', payload: [['type', 'day_off']] }), {}))
      .toEqual({ ok: true, note: 'Day-off already filed for that day (May 22, 2026) — this copy was not sent again.' })
  })
  it('names type, shift and Manila time for a replayed Start/End duplicate', () => {
    expect(alreadyFiledNote({ id: 'd', type: 'start', shift: 'DS', submitted_at: '2026-05-21T22:02:00Z' }))
      .toMatch(/^Same sound-off \(start, DS\) was already filed at May 22, 2026,? 6:02\s?AM — this copy was not sent again\.$/)
  })
  it('notes a duplicate found on the micro-shift re-file too', async () => {
    let calls = 0
    const submit = vi.fn(async () => (++calls === 1
      ? { micro_shift: { id: 's', submitted_at: 'x', minutes: 0 } }
      : { duplicate: { id: 'd', type: 'end', shift: 'NS', submitted_at: 'not-a-date' } }))
    const h = makeSoundoffHandler(submit)
    expect(await h(item({ formId: 'guard-soundoff', payload: [['type', 'end']] }), {}))
      .toEqual({ ok: true, note: 'Same sound-off (end, NS) was already filed — this copy was not sent again.' })
  })
  it('surfaces the one-day-off refusal as a NON-transient failure carrying the friendly message', async () => {
    const submit = vi.fn(async () => ({ error: ONE_DAY_OFF_MESSAGE }))
    const h = makeSoundoffHandler(submit)
    // transient:false is what stops the queue retrying forever; the message is what the user reads.
    expect(await h(item(), {})).toEqual({ ok: false, transient: false, error: ONE_DAY_OFF_MESSAGE })
    expect(submit).toHaveBeenCalledTimes(1)
  })
  // Catches: a queued Start that meets "first duty today would be erased" being auto-confirmed (it would delete a paid stint nobody saw) or retried forever instead of failing once with the fixed copy.
  it('fails a queued Start permanently with the fixed copy when the server asks to replace the first duty, and never re-files it', async () => {
    const error = 'You already ended duty today. Confirm to replace your first duty.'
    const submit = vi.fn(async () => ({ error, replace_day: { end_id: 'e1', start_at: 's', end_at: 'e', hours: 8 } }))
    const h = makeSoundoffHandler(submit)
    expect(await h(item({ formId: 'guard-soundoff', payload: [['type', 'start']] }), {})).toEqual({ ok: false, transient: false, error })
    expect(submit).toHaveBeenCalledTimes(1)
  })
  it('treats { open_session } as a permanent conflict', async () => {
    const h = makeSoundoffHandler(vi.fn(async () => ({ open_session: { id: 'o' } })))
    expect((await h(item(), {})).ok).toBe(false)
  })
  it('auto-confirms a micro_shift on replay and re-files (offline collapses timestamps)', async () => {
    let calls = 0
    let retryFd: FormData | null = null
    const submit = vi.fn(async (_p: unknown, fd: FormData) => {
      calls++
      if (calls === 1) return { micro_shift: { id: 's', submitted_at: 'x', minutes: 0 } }
      retryFd = fd
      return { ok: true as const }
    })
    const h = makeSoundoffHandler(submit)
    const res = await h(item({ formId: 'guard-soundoff', payload: [['type', 'end']] }), {})
    expect(res).toEqual({ ok: true })
    expect(calls).toBe(2)
    // The re-file carries the confirm flag so the server gate lets it through.
    expect(retryFd!.get('confirm_micro_shift')).toBe('1')
  })
  it('surfaces a permanent error if the micro_shift re-file itself fails', async () => {
    let calls = 0
    const submit = vi.fn(async () => {
      calls++
      return calls === 1
        ? { micro_shift: { id: 's', submitted_at: 'x', minutes: 0 } }
        : { error: 'No open Start of Duty to close.' }
    })
    const h = makeSoundoffHandler(submit)
    const res = await h(item({ formId: 'guard-soundoff', payload: [['type', 'end']] }), {})
    expect(res).toMatchObject({ ok: false, transient: false })
  })
  it('auto-confirms a quick_restart on replay (SA Start queued right after an End)', async () => {
    let calls = 0
    let retryFd: FormData | null = null
    const redirect = Object.assign(new Error('NEXT_REDIRECT'), { digest: 'NEXT_REDIRECT;replace;/x;307;' })
    const submit = vi.fn(async (_p: unknown, fd: FormData) => {
      calls++
      if (calls === 1) return { quick_restart: { id: 'e', submitted_at: 'x', shift: 'DS', minutes: 0 } }
      retryFd = fd
      throw redirect // sa-soundoff's success signal
    })
    const h = makeSoundoffHandler(submit)
    const res = await h(item({ payload: [['entry_type', 'start']] }), {})
    expect(res).toEqual({ ok: true })
    expect(calls).toBe(2)
    expect(retryFd!.get('confirm_quick_restart')).toBe('1')
  })
  it('surfaces a permanent error if the quick_restart re-file itself fails', async () => {
    let calls = 0
    const submit = vi.fn(async () => {
      calls++
      return calls === 1
        ? { quick_restart: { id: 'e', submitted_at: 'x', shift: null, minutes: 3 } }
        : { error: 'Something else.' }
    })
    const h = makeSoundoffHandler(submit)
    const res = await h(item({ payload: [['entry_type', 'start']] }), {})
    expect(res).toEqual({ ok: false, transient: false, error: 'Something else.' })
  })
  it('injects the scalar photo_url from uploadedUrls', async () => {
    let seen: FormData | null = null
    const h = makeSoundoffHandler(vi.fn(async (_p, fd: FormData) => { seen = fd; return { ok: true as const } }))
    await h(item(), { photo_url: ['https://x/p.jpg'] })
    expect(seen!.get('photo_url')).toBe('https://x/p.jpg')
  })
  it('maps a network TypeError to transient', async () => {
    const h = makeSoundoffHandler(vi.fn(async () => { throw new TypeError('Failed to fetch') }))
    expect(await h(item(), {})).toEqual({ ok: false, transient: true, error: 'Network — will retry.' })
  })
})

// The sa-soundoff action re-probes client_submission_id BEFORE it maps a settled-period / open-Start guard refusal (so a replay
// that already saved is a redirect-success), and only a miss reaches the handler as a refusal [RC5, C6]. The handler must then
// treat the refusal as permanent (never retry a refused period) and show the action's fixed copy.
describe('makeSoundoffHandler — settled-period guard refusals', () => {
  it('a settled-period refusal (the re-probe missed) is permanent and carries the period copy', async () => {
    const submit = vi.fn(async () => ({ error: settledPeriodMessage('2026-10-A') }))
    const h = makeSoundoffHandler(submit)
    expect(await h(item(), {})).toEqual({ ok: false, transient: false, error: settledPeriodMessage('2026-10-A') })
    expect(submit).toHaveBeenCalledTimes(1)
  })
  it('an overnight-End refusal keeps its new-duties warning', async () => {
    const h = makeSoundoffHandler(vi.fn(async () => ({ error: settledEndMessage('2026-10-A') })))
    const res = await h(item({ payload: [['entry_type', 'end']] }), {})
    expect(res).toMatchObject({ ok: false, transient: false })
    expect((res as { error: string }).error).toContain("You can't file new duties until it is done.")
  })
  it('a same-id replay whose period was settled in between is the action\'s redirect-success, so the item leaves the queue', async () => {
    const h = makeSoundoffHandler(vi.fn(async () => { throw { digest: 'NEXT_REDIRECT;/x?flash=sa_soundoff_submitted' } }))
    expect(await h(item(), {})).toEqual({ ok: true })
  })
  it('start_already_open / day_off_open_start (the action\'s open_session / day_off_open_duty shapes) are permanent', async () => {
    const a = makeSoundoffHandler(vi.fn(async () => ({ open_session: { id: 'o' } })))
    expect(await a(item(), {})).toMatchObject({ ok: false, transient: false })
    const b = makeSoundoffHandler(vi.fn(async () => ({ day_off_open_duty: { id: 'o' } })))
    expect(await b(item(), {})).toMatchObject({ ok: false, transient: false })
  })
})

// R-3: the confirm re-submit is a SECOND dispatch. After the runner gave up on the attempt (timed out, account switched,
// token no longer ours) a late "needs confirmation" answer must not start another server action.
describe('makeSoundoffHandler — replay context (no second dispatch for a stale attempt)', () => {
  const interrupted = { ok: false, transient: true, error: 'Sending was interrupted.' }
  const stale = { isCurrent: () => false }
  const live = { isCurrent: () => true }

  it('does not re-submit a quick_restart confirm when the attempt is no longer current', async () => {
    const submit = vi.fn(async () => ({ quick_restart: { id: 'e', submitted_at: 'x', shift: 'DS', minutes: 0 } }))
    const h = makeSoundoffHandler(submit)
    expect(await h(item({ payload: [['entry_type', 'start']] }), {}, stale)).toEqual(interrupted)
    expect(submit).toHaveBeenCalledTimes(1)
  })
  it('does not re-submit a micro_shift confirm when the attempt is no longer current', async () => {
    const submit = vi.fn(async () => ({ micro_shift: { id: 's', submitted_at: 'x', minutes: 0 } }))
    const h = makeSoundoffHandler(submit)
    expect(await h(item({ formId: 'guard-soundoff', payload: [['type', 'end']] }), {}, stale)).toEqual(interrupted)
    expect(submit).toHaveBeenCalledTimes(1)
  })
  it('asks isCurrent at the moment of the confirm (after the first answer), not before the first submit', async () => {
    let current = true
    const submit = vi.fn(async () => { current = false; return { micro_shift: { id: 's', submitted_at: 'x', minutes: 0 } } })
    const h = makeSoundoffHandler(submit)
    expect(await h(item({ formId: 'guard-soundoff', payload: [['type', 'end']] }), {}, { isCurrent: () => current })).toEqual(interrupted)
    expect(submit).toHaveBeenCalledTimes(1)
  })
  it('still confirms and re-files when the attempt is current, and with no context at all', async () => {
    for (const ctx of [live, undefined]) {
      let calls = 0
      const submit = vi.fn(async () => (++calls === 1 ? { quick_restart: { id: 'e', submitted_at: 'x', shift: 'DS', minutes: 0 } } : { ok: true as const }))
      const h = makeSoundoffHandler(submit)
      expect(await h(item({ payload: [['entry_type', 'start']] }), {}, ctx)).toEqual({ ok: true })
      expect(submit).toHaveBeenCalledTimes(2)
    }
  })
})

describe('makeSoundoffHandler — which Start an End belongs to', () => {
  const question = { id: 'st-1', submitted_at: '2026-10-01T00:00:00Z' }
  const asked = { confirm_start: question, error: 'We could not tell.' }
  // Catches: the replay answering by itself (ending a duty the End may not belong to), or dropping the question so the row shows a plain Retry.
  it('never answers the question itself: the row fails carrying it, also as the answer to the micro-shift re-send', async () => {
    const first = vi.fn(async () => asked)
    const expected = { ok: false, transient: false, error: 'We could not tell.', confirmStart: question }
    expect(await makeSoundoffHandler(first)(item({ payload: [['type', 'end']] }), {})).toEqual(expected)
    expect(first).toHaveBeenCalledTimes(1)
    let calls = 0
    const second = vi.fn(async () => (++calls === 1 ? { micro_shift: { id: 's', submitted_at: 'x', minutes: 0 } } : asked))
    expect(await makeSoundoffHandler(second)(item({ payload: [['type', 'end']] }), {})).toEqual(expected)
    expect(second).toHaveBeenCalledTimes(2)
  })
})
