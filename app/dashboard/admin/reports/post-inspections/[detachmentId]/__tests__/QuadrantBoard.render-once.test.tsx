import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, within, cleanup } from '@testing-library/react'
import { stubPing, resetSafeRefresh, settleProbes } from '@/__tests__/helpers/safe-refresh'
import { UNSAVED_EDITS_TOAST_TEXT } from '@/lib/ui/safe-refresh'
import type { InspectionQuadrant, InspectionQuadrantPost, PoolPost } from '@/lib/post-inspections/types'

// The six quadrant actions no longer revalidatePath; QuadrantBoard.run is the one repaint.
// moveQuadrant (two parallel updates) and deleteQuadrant (delete, then a scrub that can throw
// into { error }) may have written before a returned failure: refresh x1. renameQuadrant's
// stale-token conflict ("Another admin edited this…") refreshes x1 too. Every other returned
// failure wrote nothing: x0. A rejection repaints x1 for all six. Success x1.
const mocks = vi.hoisted(() => ({
  create: vi.fn(), rename: vi.fn(), move: vi.fn(), del: vi.fn(), addPost: vi.fn(), removePost: vi.fn(),
  refresh: vi.fn(), breadcrumb: vi.fn(), toastError: vi.fn(),
}))

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: mocks.refresh, push: vi.fn() }) }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: mocks.breadcrumb }))
vi.mock('sonner', () => ({ toast: { error: mocks.toastError, success: vi.fn(), dismiss: vi.fn() } }))
vi.mock('../../actions', () => ({
  createQuadrant: mocks.create, renameQuadrant: mocks.rename, moveQuadrant: mocks.move,
  deleteQuadrant: mocks.del, addPostToQuadrant: mocks.addPost, removePostFromQuadrant: mocks.removePost,
}))

import { dialog } from '@/__tests__/helpers/confirm-dialog'
import QuadrantBoard from '../QuadrantBoard'

const Q1: InspectionQuadrant = { id: 'q1', detachment_id: 'det-1', name: 'Tower 1', sort_order: 10, updated_at: '2026-10-01T00:00:00Z' }
const Q2: InspectionQuadrant = { id: 'q2', detachment_id: 'det-1', name: 'Tower 2', sort_order: 20, updated_at: '2026-10-02T00:00:00Z' }
const post = (id: string, code: string): PoolPost => ({
  id, post_code: code, post_name: `Post ${code}`, shift_filter: 'BOTH', command_role: null,
  post_type: 'permanent', is_active: true, display_order: 1,
})
const QPOSTS: InspectionQuadrantPost[] = [{ quadrant_id: 'q1', post_id: 'p1' }]
const STALE = 'Another admin edited this quadrant. Refresh and try again.'

function renderBoard() {
  render(<QuadrantBoard detachmentId="det-1" quadrants={[Q1, Q2]} quadrantPosts={QPOSTS}
    posts={[post('p1', 'P1'), post('p2', 'P2')]} canEdit />)
}
// Wait for the transition to settle (controls re-enabled) before asserting a count.
const settled = () => waitFor(() => expect(screen.getAllByLabelText('Move down')[0]).toBeEnabled())

type Op = {
  name: string
  mock: ReturnType<typeof vi.fn>
  args: unknown[]
  trigger: () => unknown
  msg: string
  label: string
  /** a returned failure may follow a write -> repaint x1 */
  w: boolean
  plainError: string
}
const OPS: Op[] = [
  {
    name: 'createQuadrant', mock: mocks.create, args: ['det-1', 'Tower 3'],
    trigger: () => {
      fireEvent.change(screen.getByPlaceholderText(/New quadrant name/), { target: { value: 'Tower 3' } })
      fireEvent.click(screen.getByRole('button', { name: 'Add quadrant' }))
    },
    msg: 'Add failed — check your connection and try again. The quadrant may already be added.',
    label: 'post-inspections:quadrant-create', w: false, plainError: 'A quadrant named "Tower 3" already exists.',
  },
  {
    name: 'renameQuadrant', mock: mocks.rename, args: ['q1', 'Tower One', Q1.updated_at],
    trigger: () => {
      fireEvent.click(screen.getByRole('button', { name: 'Tower 1' }))
      fireEvent.change(screen.getByDisplayValue('Tower 1'), { target: { value: 'Tower One' } })
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    },
    msg: 'Rename failed — check your connection and try again. The name may already be saved.',
    label: 'post-inspections:quadrant-rename', w: false, plainError: 'A quadrant named "Tower One" already exists.',
  },
  {
    name: 'moveQuadrant', mock: mocks.move, args: ['q2', 'up'],
    trigger: () => fireEvent.click(screen.getAllByLabelText('Move up')[1]),
    msg: 'Move failed — check your connection and try again. The order may already have changed.',
    label: 'post-inspections:quadrant-move', w: true, plainError: 'update failed',
  },
  {
    name: 'deleteQuadrant', mock: mocks.del, args: ['q1'],
    // Delete goes through the in-app confirm dialog: open it, then confirm.
    trigger: async () => {
      fireEvent.click(screen.getAllByLabelText('Delete quadrant')[0])
      fireEvent.click(within(await dialog()).getByRole('button', { name: 'Delete' }))
    },
    msg: 'Delete failed — check your connection and try again. The quadrant may already be deleted.',
    label: 'post-inspections:quadrant-delete', w: true, plainError: 'Failed to delete quadrant',
  },
  {
    name: 'addPostToQuadrant', mock: mocks.addPost, args: ['q1', 'p2'],
    trigger: () => fireEvent.change(document.querySelectorAll('select')[0], { target: { value: 'p2' } }),
    msg: 'Assign failed — check your connection and try again. The post may already be assigned.',
    label: 'post-inspections:quadrant-add-post', w: false, plainError: 'Post does not belong to this detachment.',
  },
  {
    name: 'removePostFromQuadrant', mock: mocks.removePost, args: ['p1', 'det-1'],
    trigger: () => fireEvent.click(screen.getByLabelText('Remove P1')),
    msg: 'Remove failed — check your connection and try again. The post may already be removed.',
    label: 'post-inspections:quadrant-remove-post', w: false, plainError: 'Failed to remove post',
  },
]

beforeEach(() => {
  vi.clearAllMocks()
})
afterEach(() => { vi.restoreAllMocks() })

async function fire(op: Op) {
  renderBoard()
  await op.trigger()
  await waitFor(() => expect(op.mock).toHaveBeenCalledTimes(1))
  expect(op.mock).toHaveBeenCalledWith(...op.args)
}

// The recovery refresh probes /api/public/ping first (useSafeRefresh): the server answers unless a test flips it.
let ping: ReturnType<typeof stubPing>
beforeEach(() => { ping = stubPing() })
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

describe('QuadrantBoard — move down passes the right action + args', () => {
  it('Move down on the first quadrant -> moveQuadrant(q1, down)', async () => {
    mocks.move.mockResolvedValue({ ok: true })
    renderBoard()
    fireEvent.click(screen.getAllByLabelText('Move down')[0])
    await waitFor(() => expect(mocks.move).toHaveBeenCalledTimes(1))
    expect(mocks.move).toHaveBeenCalledWith('q1', 'down')
    await settled()
  })
})

for (const op of OPS) {
  describe(`QuadrantBoard ${op.name} — one render per click`, () => {
    it('success: refresh x1, no error toast', async () => {
      op.mock.mockResolvedValue({ ok: true })
      await fire(op)
      await settled()
      await waitFor(() => expect(mocks.refresh).toHaveBeenCalledTimes(1))
      expect(mocks.toastError).not.toHaveBeenCalled()
    })

    it(`returned { error }: error toast, refresh x${op.w ? 1 : 0}`, async () => {
      op.mock.mockResolvedValue({ error: op.plainError })
      await fire(op)
      await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith(op.plainError))
      await settled()
      expect(mocks.refresh).toHaveBeenCalledTimes(op.w ? 1 : 0)
    })

    it('rejects: PR B message (no raw text), breadcrumb, refresh x1, controls re-enabled', async () => {
      op.mock.mockRejectedValue(new Error('socket hang up'))
      await fire(op)
      await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith(op.msg))
      expect(JSON.stringify(mocks.toastError.mock.calls)).not.toContain('socket hang up')
      expect(mocks.breadcrumb).toHaveBeenCalledWith('action.rejected', op.label)
      await settled()
      await waitFor(() => expect(mocks.refresh).toHaveBeenCalledTimes(1))
    })

    it('server unreachable (rejects, ping fails): no refresh, connection toast shown, the fixed text stays', async () => {
      ping.setReachable(false)
      op.mock.mockRejectedValue(new Error('socket hang up'))
      await fire(op)
      await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith(op.msg))
      expect(JSON.stringify(mocks.toastError.mock.calls)).not.toContain('socket hang up')
      expect(mocks.breadcrumb).toHaveBeenCalledWith('action.rejected', op.label)
      await settled()
      await settleProbes()
      expect(mocks.refresh).not.toHaveBeenCalled()
      expect(mocks.toastError).toHaveBeenCalledWith(UNSAVED_EDITS_TOAST_TEXT, expect.anything())
    })
  })
}

describe('QuadrantBoard renameQuadrant — stale conflict', () => {
  it('the flag, not the message text, decides the repaint: same message without stale: refresh x0', async () => {
    mocks.rename.mockResolvedValue({ error: STALE })
    await fire(OPS[1])
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith(STALE))
    await settled()
    expect(mocks.refresh).not.toHaveBeenCalled()
  })

  it('returned { error, stale: true }: error toast + refresh x1 (client updated_at is stale)', async () => {
    mocks.rename.mockResolvedValue({ error: STALE, stale: true })
    await fire(OPS[1])
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith(STALE))
    await settled()
    await waitFor(() => expect(mocks.refresh).toHaveBeenCalledTimes(1))
  })
})

describe('QuadrantBoard renameQuadrant — a stale conflict closes the rename input', () => {
  it('the draft is dropped so the refreshed name shows (rerender with the other admin\'s name)', async () => {
    mocks.rename.mockResolvedValue({ error: STALE, stale: true })
    const props = { detachmentId: 'det-1', quadrantPosts: QPOSTS, posts: [post('p1', 'P1'), post('p2', 'P2')], canEdit: true }
    const { rerender } = render(<QuadrantBoard {...props} quadrants={[Q1, Q2]} />)
    await OPS[1].trigger()
    await waitFor(() => expect(mocks.rename).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByDisplayValue('Tower One')).toBeNull())
    await settled()
    // the refresh brings the other admin's rename and a fresh token
    rerender(<QuadrantBoard {...props} quadrants={[{ ...Q1, name: 'Tower Uno', updated_at: '2026-10-09T00:00:00Z' }, Q2]} />)
    expect(screen.getByRole('button', { name: 'Tower Uno' })).toBeInTheDocument()
    expect(screen.queryByDisplayValue('Tower One')).toBeNull()
  })

  it('a plain returned error keeps the draft open (only a stale conflict closes it)', async () => {
    mocks.rename.mockResolvedValue({ error: 'A quadrant named "Tower One" already exists.' })
    await fire(OPS[1])
    await settled()
    expect(screen.getByDisplayValue('Tower One')).toBeInTheDocument()
  })
})

describe('QuadrantBoard — form state after a failed create / rename', () => {
  it('create: returned error keeps the typed name; success clears it', async () => {
    mocks.create.mockResolvedValueOnce({ error: 'A quadrant named "Tower 3" already exists.' })
    await fire(OPS[0])
    await settled()
    expect(screen.getByPlaceholderText(/New quadrant name/)).toHaveValue('Tower 3')
  })

  it('create: a rejection keeps the typed name', async () => {
    mocks.create.mockRejectedValueOnce(new Error('socket hang up'))
    await fire(OPS[0])
    await settled()
    expect(screen.getByPlaceholderText(/New quadrant name/)).toHaveValue('Tower 3')
  })

  it('rename: a returned error keeps the rename input open', async () => {
    mocks.rename.mockResolvedValueOnce({ error: 'A quadrant named "Tower One" already exists.' })
    await fire(OPS[1])
    await settled()
    expect(screen.getByDisplayValue('Tower One')).toBeInTheDocument()
  })

  it('rename: a rejection keeps the rename input open', async () => {
    mocks.rename.mockRejectedValueOnce(new Error('socket hang up'))
    await fire(OPS[1])
    await settled()
    expect(screen.getByDisplayValue('Tower One')).toBeInTheDocument()
  })
})
