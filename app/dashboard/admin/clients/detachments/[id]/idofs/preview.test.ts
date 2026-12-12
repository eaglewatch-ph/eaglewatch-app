// app/dashboard/admin/clients/detachments/[id]/idofs/preview.test.ts
//
// Task 10 Step 2: previewIdofChange — pure comparison of the IDOF form's
// in-progress draft against the site's live posts, via the shared
// comparePostsToIdof used everywhere else in this feature.
import { describe, expect, it } from 'vitest'
import { etonPosts, idofLine } from '@/lib/post-proposals/test-fixtures'
import { previewIdofChange } from './preview'

const TODAY = '2026-09-24'

describe('previewIdofChange', () => {
  it('(a) editing a permanent line down by 1/1 shows the delta and confirms today already matches', () => {
    const live = etonPosts() // 76 DS + 58 NS permanent, every day
    const line = idofLine({ ds: 76, ns: 58, postType: 'permanent', start: '2026-01-01' })
    const draft = { ...idofLine({ ds: 75, ns: 59, postType: 'permanent', start: '2026-01-01' }), id: line.id }

    const result = previewIdofChange({ live, ledger: [line], draft, editingId: line.id, today: TODAY })

    expect(result.now.mismatch).toBe(false)
    expect(result.after.summary).toEqual({ DS: '+1 every day', NS: '−1 every day' })
  })

  it('(b) editing a permanent line to temporary shows the preview and creates a mismatch', () => {
    const live = etonPosts()
    const line = idofLine({ ds: 76, ns: 58, postType: 'permanent', start: '2026-01-01' })
    const draft = { ...idofLine({ ds: 76, ns: 58, postType: 'temporary', start: '2026-01-01' }), id: line.id }

    const result = previewIdofChange({ live, ledger: [line], draft, editingId: line.id, today: TODAY })

    expect(result.show).toBe(true)
    expect(result.after.mismatch).toBe(true)
  })

  it('(c) a brand-new temporary line never shows and is flagged temporary-only', () => {
    const live = etonPosts()
    const draft = idofLine({ ds: 5, postType: 'temporary', start: TODAY })

    const result = previewIdofChange({ live, ledger: [], draft, editingId: null, today: TODAY })

    expect(result.show).toBe(false)
    expect(result.draftIsTemporaryOnly).toBe(true)
  })

  it('(d) a new permanent line starting in the future anchors the preview at its start date', () => {
    const live = etonPosts()
    const draft = idofLine({ ds: 76, ns: 58, postType: 'permanent', start: '2026-10-05' })

    const result = previewIdofChange({ live, ledger: [], draft, editingId: null, today: TODAY })

    expect(result.anchor).toBe('2026-10-05')
    expect(result.afterAtStart).not.toBeNull()
  })

  it('(e) no active permanent live posts hides the preview even for a permanent draft', () => {
    const draft = idofLine({ ds: 76, ns: 58, postType: 'permanent', start: '2026-01-01' })

    const result = previewIdofChange({ live: [], ledger: [], draft, editingId: null, today: TODAY })

    expect(result.show).toBe(false)
  })

  it('(f) a decrease line reduces the after authorization', () => {
    const live = etonPosts()
    const base = idofLine({ ds: 76, ns: 58, postType: 'permanent', requestType: 'increase', start: '2026-01-01' })
    const decrease = idofLine({ ds: 1, postType: 'permanent', requestType: 'decrease', start: '2026-01-01' })

    const result = previewIdofChange({ live, ledger: [base], draft: decrease, editingId: null, today: TODAY })

    const dsCell = result.after.cells.find((c) => c.shift === 'DS' && c.dow === 'monday')
    expect(dsCell?.authorized).toBe(75)
  })
})
