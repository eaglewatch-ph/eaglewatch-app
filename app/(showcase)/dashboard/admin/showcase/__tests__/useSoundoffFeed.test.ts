// toSoundoffEvent — the realtime INSERT payload → SoundoffEvent mapping.
// guard_soundoffs.submitted_at is NOT NULL DEFAULT now(), so a payload
// without it is malformed; it is dropped rather than stamped with the
// viewer's device clock (lint:clock-render R2b).
import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/supabase/client', () => ({ createClient: () => ({}) }))

import { toSoundoffEvent } from '../useSoundoffFeed'

describe('toSoundoffEvent', () => {
  it('maps a full INSERT row, keeping the server submitted_at', () => {
    expect(
      toSoundoffEvent({ id: 7, type: 'start', detachment_id: 'd-1', submitted_at: '2026-09-30T01:02:03+00:00' }),
    ).toEqual({ id: '7', kind: 'start', detachmentId: 'd-1', submittedAt: '2026-09-30T01:02:03+00:00' })
  })
  it('drops a row with no submitted_at instead of reading the clock', () => {
    const spy = vi.spyOn(Date, 'now')
    expect(toSoundoffEvent({ id: 7, type: 'start', detachment_id: 'd-1' })).toBeNull()
    expect(spy).not.toHaveBeenCalled()
    spy.mockRestore()
  })
  it('drops a row with no id', () => {
    expect(toSoundoffEvent({ type: 'start', submitted_at: '2026-09-30T01:02:03+00:00' })).toBeNull()
    expect(toSoundoffEvent(null)).toBeNull()
  })
  it('maps a missing detachment_id / type to null / empty', () => {
    expect(toSoundoffEvent({ id: 'x', submitted_at: 's' })).toEqual({ id: 'x', kind: '', detachmentId: null, submittedAt: 's' })
  })
})
