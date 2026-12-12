import { describe, it, expect, vi, beforeEach } from 'vitest'
import { renderHook, waitFor } from '@testing-library/react'
const fetchOptionList = vi.fn()
vi.mock('@/lib/option-lists/actions', () => ({ fetchOptionList: (...a: unknown[]) => fetchOptionList(...a) }))
const breadcrumb = vi.fn()
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: (...a: unknown[]) => breadcrumb(...a) }))
import { useOptionList } from '@/components/managed-combobox/useOptionList'
import type { OptionListKey } from '@/lib/option-lists/registry'

const NONE = { canAdd: false, canManage: false }

// Call counts must not depend on the order the tests run in.
beforeEach(() => { fetchOptionList.mockReset(); breadcrumb.mockReset() }) // braces: a returned mock would be run as teardown

describe('useOptionList', () => {
  it('loads once and exposes options + perms', async () => {
    fetchOptionList.mockResolvedValue({ ok: true, options: [{ id: '1', label: 'Awol', count: 3 }], perms: { canAdd: true, canManage: true } })
    const { result, rerender } = renderHook(() => useOptionList('offense'))
    await waitFor(() => expect(result.current.loading).toBe(false))
    rerender()
    expect(fetchOptionList).toHaveBeenCalledTimes(1)
    expect(result.current.options).toHaveLength(1)
    expect(result.current.perms).toEqual({ canAdd: true, canManage: true })
    expect(result.current.error).toBeNull()
  })

  it('degrades to free text on a refused load, showing the action’s own fixed copy', async () => {
    fetchOptionList.mockResolvedValue({ ok: false, error: 'Couldn’t load the list — try again.' })
    const { result } = renderHook(() => useOptionList('offense'))
    await waitFor(() => expect(result.current.error).toBe('Couldn’t load the list — try again.'))
    expect(result.current.loading).toBe(false)
    expect(result.current.perms).toEqual(NONE)
    expect(breadcrumb).not.toHaveBeenCalled() // an answered refusal is not a rejected call
  })

  it('a rejected fetch (deploy / network blip) shows fixed retry text, never the exception’s message, and leaves a breadcrumb', async () => {
    fetchOptionList.mockRejectedValue(new Error('Failed to fetch https://internal.example/_next/action?id=abc123'))
    const { result } = renderHook(() => useOptionList('offense'))
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.error).toBe('Couldn’t load the list — try again.')
    expect(result.current.options).toEqual([])
    expect(result.current.perms).toEqual(NONE)
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'option-lists:fetch')
  })

  it('a redirect thrown by the action is navigation, not a failure: no error text, no breadcrumb', async () => {
    fetchOptionList.mockRejectedValue(Object.assign(new Error('NEXT_REDIRECT'), { digest: 'NEXT_REDIRECT;replace;/login;307;' }))
    const { result } = renderHook(() => useOptionList('offense'))
    await waitFor(() => expect(fetchOptionList).toHaveBeenCalled())
    await new Promise((r) => setTimeout(r, 20))
    expect(result.current.error).toBeNull()
    expect(breadcrumb).not.toHaveBeenCalled()
  })

  it('a rejection that is not an Error gets the same fixed text', async () => {
    fetchOptionList.mockRejectedValue('boom')
    const { result } = renderHook(() => useOptionList('offense'))
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.error).toBe('Couldn’t load the list — try again.')
    expect(result.current.perms).toEqual(NONE)
  })

  it('a new listKey starts loading again and drops the previous list (never shows list A under key B)', async () => {
    fetchOptionList.mockResolvedValueOnce({ ok: true, options: [{ id: '1', label: 'Awol' }], perms: { canAdd: true, canManage: true } })
    const { result, rerender } = renderHook(({ k }: { k: OptionListKey }) => useOptionList(k), { initialProps: { k: 'offense' as OptionListKey } })
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.options).toHaveLength(1)

    let finish!: (v: unknown) => void
    fetchOptionList.mockReturnValueOnce(new Promise((r) => { finish = r }))
    rerender({ k: 'uniform_item' })
    await waitFor(() => expect(result.current.loading).toBe(true))
    expect(result.current.options).toEqual([])
    expect(result.current.perms).toEqual(NONE)
    expect(result.current.error).toBeNull()
    expect(fetchOptionList).toHaveBeenLastCalledWith('uniform_item')

    finish({ ok: true, options: [{ id: '7', label: 'Boots' }], perms: { canAdd: false, canManage: false } })
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.options).toEqual([{ id: '7', label: 'Boots' }])
  })
})
