// Preview and save of new orders: one request key per page, Save off while something stops it, the latest preview wins.
import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SAVE_NO_ANSWER_TEXT, useOrderSave } from '../useOrderSave'

const m = vi.hoisted(() => ({ preview: vi.fn(), save: vi.fn() }))

vi.mock('../../actions', () => ({ previewPromotionOrders: m.preview, savePromotionOrders: m.save }))
vi.mock('@/lib/ui/safe-refresh', () => ({
  useSafeRefresh: () => vi.fn(async () => 'refreshed'), noteServerReached: () => false, UNSAVED_EDITS_TOAST_TEXT: '',
}))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))

const drafts = (fingerprint: string, readiness: { kind: string }[] = []) => ({ fingerprint, orders: [{ readiness, minDate: null }] })
const ok = (data: unknown) => ({ ok: true, data })
const onSaved = vi.fn()

const mount = () => renderHook(
  ({ site }) => useOrderSave({ orders: [{ siteIds: [site] }], orderDate: '2027-01-02', today: '2027-01-02', stamp: '', onSaved }),
  { initialProps: { site: 'narra' } },
)
const settle = () => act(async () => {})
const press = async (hook: ReturnType<typeof mount>) => {
  await act(async () => { hook.result.current.save() })
}

beforeEach(() => {
  vi.clearAllMocks()
  m.preview.mockResolvedValue(ok(drafts('seen')))
})
afterEach(cleanup)

describe('useOrderSave', () => {
  // A new key on the second press would make the same orders twice when the first save did go through.
  it('keeps one request key over a call with no answer and a changed answer', async () => {
    m.save
      .mockRejectedValueOnce(new TypeError('network'))
      .mockResolvedValueOnce({ error: 'Not saved. Check the sheet.', code: 'changed', data: drafts('fresh') })
      .mockResolvedValueOnce(ok({ requestKey: 'k', orders: [{ id: 'o1', number: 'PO-2027-0001' }] }))
    const hook = mount()
    await settle()

    await press(hook)
    expect(hook.result.current.error).toBe(SAVE_NO_ANSWER_TEXT)
    await press(hook)
    expect(hook.result.current.drafts?.fingerprint).toBe('fresh')
    await press(hook)

    const sent = m.save.mock.calls.map((c) => c[0])
    expect(sent.map((s) => s.fingerprint)).toEqual(['seen', 'seen', 'fresh'])
    expect(new Set(sent.map((s) => s.requestKey)).size).toBe(1)
    expect(onSaved).toHaveBeenCalledTimes(1)
  })

  // A sheet with a placeholder on it must not be sent to be saved.
  it('is off while an item stops the save, and on with warnings only', async () => {
    m.preview.mockResolvedValue(ok(drafts('seen', [{ kind: 'placeholder' }])))
    const hook = mount()
    await settle()
    expect(hook.result.current.canSave).toBe(false)
    await press(hook)
    expect(m.save).not.toHaveBeenCalled()

    m.preview.mockResolvedValue(ok(drafts('seen', [{ kind: 'no-supervisor-since' }])))
    await act(async () => { hook.result.current.reload() })
    expect(hook.result.current.canSave).toBe(true)
  })

  // A slow answer for the earlier choice of detachments would put their sheet under the new one, ready to save.
  it('does not let a late preview answer replace a newer one', async () => {
    const answers: ((value: unknown) => void)[] = []
    m.preview.mockImplementation(() => new Promise((resolve) => answers.push(resolve)))
    const hook = mount()
    await settle()
    hook.rerender({ site: 'molave' })
    await settle()
    expect(hook.result.current.canSave).toBe(false)

    await act(async () => answers[1](ok(drafts('new'))))
    await act(async () => answers[0](ok(drafts('old'))))

    expect(hook.result.current.drafts?.fingerprint).toBe('new')
    expect(hook.result.current.canSave).toBe(true)
  })
})
