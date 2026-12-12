import { describe, it, expect } from 'vitest'
import { renderHook, act } from '@testing-library/react'
import { useScreeningCriteria } from '@/app/dashboard/admin/deployment/guard-movement/forms/shared/ScreeningCriteria'

describe('useScreeningCriteria — attachment aggregate', () => {
  it('pending/hasError aggregate across the three slots', async () => {
    const { result } = renderHook(() => useScreeningCriteria())
    expect(result.current.attachmentsPending).toBe(false)
    expect(result.current.attachmentsHaveError).toBe(false)

    await act(async () => { result.current.setTextedAttachment({ url: null, pending: true, hasError: false }) })
    expect(result.current.attachmentsPending).toBe(true)

    // calledAttachment is included in the aggregate — a regression dropping it
    // would leave attachmentsPending false here even though a slot is pending.
    await act(async () => { result.current.setTextedAttachment({ url: null, pending: false, hasError: false }) })
    await act(async () => { result.current.setCalledAttachment({ url: null, pending: true, hasError: false }) })
    expect(result.current.attachmentsPending).toBe(true)
    // Reset so it doesn't bleed into the next assertions.
    await act(async () => { result.current.setCalledAttachment({ url: null, pending: false, hasError: false }) })

    await act(async () => { result.current.setTextedAttachment({ url: 'u1', pending: false, hasError: false }) })
    await act(async () => { result.current.setProofAttachment({ url: null, pending: false, hasError: true }) })
    expect(result.current.attachmentsPending).toBe(false)
    expect(result.current.attachmentsHaveError).toBe(true)
    expect(result.current.textedAttachment.url).toBe('u1')
  })
})
