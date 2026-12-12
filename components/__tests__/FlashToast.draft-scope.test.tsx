import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render } from '@testing-library/react'

// The Beyond 12 report keeps one draft per detachment. Its success redirect carries `draft_scope=det:<id>` next to
// `flash=beyond12_sent`; FlashToast must hand the scope to clearDraftsForFlash and strip BOTH params so a refresh replays nothing.
const toast = vi.hoisted(() => ({ error: vi.fn(), info: vi.fn(), success: vi.fn() }))
const clear = vi.hoisted(() => vi.fn())
const strip = vi.hoisted(() => vi.fn())
let params: Record<string, string> = {}
vi.mock('sonner', () => ({ toast }))
vi.mock('next/navigation', () => ({ useSearchParams: () => ({ get: (k: string) => params[k] ?? null }) }))
vi.mock('@/lib/use-url-params', () => ({ useUrlParams: () => ({ writeParams: strip }) }))
vi.mock('@/lib/forms/flash-draft-clear', () => ({ clearDraftsForFlash: clear }))

import FlashToast from '@/components/FlashToast'

beforeEach(() => { vi.clearAllMocks(); params = {} })

describe('FlashToast — draft_scope', () => {
  it('passes the scope to the draft clear and strips flash and draft_scope', () => {
    params = { flash: 'beyond12_sent', draft_scope: 'det:abc' }
    render(<FlashToast />)
    expect(clear).toHaveBeenCalledWith('beyond12_sent', 'det:abc')
    expect(toast.success).toHaveBeenCalledWith('Report sent.')
    const mutate = strip.mock.calls[0][0] as (sp: URLSearchParams) => void
    const sp = new URLSearchParams('flash=beyond12_sent&draft_scope=det%3Aabc&sent=1')
    mutate(sp)
    expect(sp.has('flash')).toBe(false)
    expect(sp.has('draft_scope')).toBe(false)
    expect(sp.get('sent')).toBe('1')
  })

  it('no scope: the clear gets none (every other form behaves as before)', () => {
    params = { flash: 'uir_submitted' }
    render(<FlashToast />)
    expect(clear).toHaveBeenCalledWith('uir_submitted', null)
  })
})
