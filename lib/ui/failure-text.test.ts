import { describe, expect, it, vi } from 'vitest'
import { failedText, loadFailedText, maybeDoneText } from '@/lib/ui/failure-text'

vi.mock('server-only', () => ({}))

describe('failure-text', () => {
  it('failedText words a failure with the verb', () => {
    expect(failedText('Save')).toBe('Save failed — check your connection and try again.')
  })

  it('maybeDoneText adds the may-already-be-done sentence', () => {
    expect(maybeDoneText('Delete', 'deleted')).toBe(
      'Delete failed — check your connection and try again. It may already be deleted.',
    )
  })

  it("loadFailedText words a failed load with what couldn't load", () => {
    expect(loadFailedText('the batches')).toBe("Couldn't load the batches — reload and try again.")
  })

  it('action-failure re-exports the same functions (one source for the wording)', async () => {
    const af = await import('@/lib/supabase/action-failure')
    expect(af.failedText).toBe(failedText)
    expect(af.maybeDoneText).toBe(maybeDoneText)
  })
})

describe('actionFailureText', () => {
  it('a signed-out rejection gets the signed-out note instead of the fallback', async () => {
    const { actionFailureText } = await import('@/lib/ui/failure-text')
    const { SIGNED_OUT_BODY, SIGNED_OUT_DIGEST, SIGNED_OUT_NOTE } = await import('@/lib/auth/signed-out')
    expect(SIGNED_OUT_NOTE).toBe('You are signed out. Sign in again in a new tab, then try again.')
    expect(actionFailureText(new Error(SIGNED_OUT_BODY), failedText('Save'))).toBe(SIGNED_OUT_NOTE)
    expect(actionFailureText(Object.assign(new Error('x'), { digest: SIGNED_OUT_DIGEST }), failedText('Save'))).toBe(SIGNED_OUT_NOTE)
  })

  it('an account-gate rejection says why, not "check your connection" (#716)', async () => {
    const { actionFailureText } = await import('@/lib/ui/failure-text')
    const { TRAINING_LOCK_BODY } = await import('@/lib/auth/account-gate')
    expect(actionFailureText(new Error(TRAINING_LOCK_BODY), failedText('Save')))
      .toBe('Finish your required training first, then try again.')
  })

  it('any other error keeps the fixed fallback (never the error text)', async () => {
    const { actionFailureText } = await import('@/lib/ui/failure-text')
    expect(actionFailureText(new Error('boom'), failedText('Save'))).toBe('Save failed — check your connection and try again.')
    expect(actionFailureText(undefined, 'x')).toBe('x')
  })
})
