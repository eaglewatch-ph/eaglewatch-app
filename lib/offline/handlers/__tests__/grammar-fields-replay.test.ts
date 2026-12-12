// lib/offline/handlers/__tests__/grammar-fields-replay.test.ts
// A queued submit carries __grammar_token / __grammar_decisions in its payload (the host writes them to the
// FormData before submitWithOfflineFallback); replay must hand them to the action UNCHANGED so the recorder
// binds the ORIGINAL token (spec §17.5.3 "Offline"; master plan token lifecycle).
import { describe, it, expect, vi } from 'vitest'
import { makeGuardUirHandler } from '../guard-uir'
import { makeFormDataRedirectHandler } from '../form-data-redirect'
import type { QueueItem } from '../../queue'

const DECISIONS = '[{"checkId":"11111111-1111-4111-8111-111111111111","finalText":"The guard was seen sleeping."}]'
const item = (): QueueItem => ({
  id: 'i1', v: 1, formId: 'x', userId: 'u1', clientSubmissionId: 'cs1', kind: 'formdata',
  payload: [['what_text', 'The guard was seen sleeping.'], ['__grammar_token', 'tok-original'], ['__grammar_decisions', DECISIONS]],
  doneUrls: [], pendingPhotos: [], status: 'pending', attempts: 0, savedAt: 0, label: 'x',
})
const redirect = () => { throw { digest: 'NEXT_REDIRECT;replace;/x;307;' } }

describe('queue replay keeps the grammar fields', () => {
  it('guard UIR handler', async () => {
    const submit = vi.fn(async (_prev: unknown, _fd: FormData) => redirect())
    expect(await makeGuardUirHandler(submit as never)(item(), {})).toEqual({ ok: true })
    const fd = submit.mock.calls[0][1]
    expect(fd.get('__grammar_token')).toBe('tok-original')
    expect(fd.get('__grammar_decisions')).toBe(DECISIONS)
    expect(fd.get('client_submission_id')).toBe('cs1')
  })
  it('generic FormData-redirect handler (CI + both inspections)', async () => {
    const call = vi.fn(async (_fd: FormData) => redirect())
    expect(await makeFormDataRedirectHandler(call as never)(item(), {})).toEqual({ ok: true })
    const fd = call.mock.calls[0][0]
    expect(fd.get('__grammar_token')).toBe('tok-original')
    expect(fd.get('__grammar_decisions')).toBe(DECISIONS)
  })
})
