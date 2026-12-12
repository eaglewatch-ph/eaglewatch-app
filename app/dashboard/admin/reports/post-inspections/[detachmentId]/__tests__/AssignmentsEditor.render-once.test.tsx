import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, within, cleanup } from '@testing-library/react'
import { stubPing, resetSafeRefresh, settleProbes } from '@/__tests__/helpers/safe-refresh'
import { UNSAVED_EDITS_TOAST_TEXT } from '@/lib/ui/safe-refresh'
import type {
  InspectionAssignment, InspectionQuadrant, InspectionQuadrantPost, PoolPost,
} from '@/lib/post-inspections/types'

// createAssignment / updateAssignment / deleteAssignment no longer revalidatePath;
// AssignmentsEditor.run is the one repaint. Each is a single statement, so a returned { error }
// wrote nothing (x0) EXCEPT updateAssignment's stale-token conflict ("Another admin edited
// this…"): the row's updated_at is stale and every retry fails until a repaint, so that return
// repaints x1. A rejection repaints x1. Success x1.
const mocks = vi.hoisted(() => ({
  create: vi.fn(), update: vi.fn(), del: vi.fn(),
  refresh: vi.fn(), breadcrumb: vi.fn(), toastError: vi.fn(),
}))

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: mocks.refresh, push: vi.fn() }) }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: mocks.breadcrumb }))
vi.mock('sonner', () => ({ toast: { error: mocks.toastError, success: vi.fn(), dismiss: vi.fn() } }))
vi.mock('../../actions', () => ({
  createAssignment: mocks.create, updateAssignment: mocks.update, deleteAssignment: mocks.del,
}))

import { dialog } from '@/__tests__/helpers/confirm-dialog'
import AssignmentsEditor from '../AssignmentsEditor'

const post = (id: string, code: string): PoolPost => ({
  id, post_code: code, post_name: `Post ${code}`, shift_filter: 'BOTH', command_role: null,
  post_type: 'permanent', is_active: true, display_order: 1,
})
const POSTS = [post('sp1', 'SP1'), post('sp2', 'SP2'), post('p1', 'P1'), post('p2', 'P2'), post('p3', 'P3')]
const QUADRANTS: InspectionQuadrant[] = [
  { id: 'q1', detachment_id: 'det-1', name: 'Tower 1', sort_order: 10, updated_at: '2026-10-01T00:00:00Z' },
]
const QPOSTS: InspectionQuadrantPost[] = ['p1', 'p2', 'p3'].map((post_id) => ({ quadrant_id: 'q1', post_id }))
// DS row: covers all (3 covered posts) x 2 rounds -> suggested 6, current required 4 ("Use" shows).
const A1: InspectionAssignment = {
  id: 'a1', detachment_id: 'det-1', supervisory_post_id: 'sp1', shift: 'DS', covers_all: true,
  quadrant_ids: [], rounds_per_shift: 2, required_checks_per_shift: 4, is_active: true,
  updated_at: '2026-10-03T00:00:00Z',
}
const STALE = 'Another admin edited this assignment. Refresh and try again.'

function renderEditor() {
  render(<AssignmentsEditor detachmentId="det-1" assignments={[A1]} quadrants={QUADRANTS}
    quadrantPosts={QPOSTS} posts={POSTS} canEdit />)
}
// Wait for the transition to settle (controls re-enabled) before asserting a count.
const settled = () => waitFor(() => expect(screen.getByLabelText('Rounds')).toBeEnabled())

// ---- triggers, one per call site ----
const toggleActive = () => fireEvent.click(screen.getByRole('switch'))
const blurRounds = () => {
  const input = screen.getByLabelText('Rounds')
  fireEvent.change(input, { target: { value: '3' } })
  fireEvent.blur(input)
}
const blurRequired = () => {
  const input = screen.getByLabelText('Required / shift')
  fireEvent.change(input, { target: { value: '9' } })
  fireEvent.blur(input)
}
const clickUse = () => fireEvent.click(screen.getByRole('button', { name: 'Use' }))
const saveCoverage = () => {
  fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
}
// Delete goes through the in-app confirm dialog: open it, then confirm.
const clickDelete = async () => {
  fireEvent.click(screen.getByLabelText('Delete assignment'))
  fireEvent.click(within(await dialog()).getByRole('button', { name: 'Delete' }))
}
const addAssignment = () => {
  fireEvent.click(screen.getByRole('button', { name: '+ Add DS assignment' }))
  fireEvent.change(screen.getByLabelText('Supervisory post'), { target: { value: 'sp2' } })
  fireEvent.click(screen.getByRole('button', { name: 'Add assignment' }))
}

beforeEach(() => {
  vi.clearAllMocks()
})
afterEach(() => { vi.restoreAllMocks() })

// The recovery refresh probes /api/public/ping first (useSafeRefresh): the server answers unless a test flips it.
let ping: ReturnType<typeof stubPing>
beforeEach(() => { ping = stubPing() })
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

describe('AssignmentsEditor — every call site passes the right action + args', () => {
  const cases: Array<[string, () => unknown, ReturnType<typeof vi.fn>, unknown[]]> = [
    ['rounds blur', blurRounds, mocks.update, ['a1', { roundsPerShift: 3 }, A1.updated_at]],
    ['required-checks blur', blurRequired, mocks.update, ['a1', { requiredChecksPerShift: 9 }, A1.updated_at]],
    ['suggested "Use"', clickUse, mocks.update, ['a1', { requiredChecksPerShift: 6 }, A1.updated_at]],
    ['active switch', toggleActive, mocks.update, ['a1', { isActive: false }, A1.updated_at]],
    ['coverage Save', saveCoverage, mocks.update, ['a1', { coversAll: true, quadrantIds: [] }, A1.updated_at]],
    ['delete', clickDelete, mocks.del, ['a1']],
    ['add', addAssignment, mocks.create, [{
      detachmentId: 'det-1', supervisoryPostId: 'sp2', shift: 'DS', coversAll: true, quadrantIds: [],
      roundsPerShift: 1, requiredChecksPerShift: 3,
    }]],
  ]
  for (const [name, trigger, mock, args] of cases) {
    it(`${name} -> ${args.length === 1 && typeof args[0] === 'object' ? 'createAssignment' : mock === mocks.del ? 'deleteAssignment' : 'updateAssignment'}`, async () => {
      mock.mockResolvedValue({ ok: true })
      renderEditor()
      await trigger()
      await waitFor(() => expect(mock).toHaveBeenCalledTimes(1))
      expect(mock).toHaveBeenCalledWith(...args)
      await settled()
    })
  }
})

type Op = {
  name: string
  mock: ReturnType<typeof vi.fn>
  trigger: () => unknown
  msg: string
  label: string
  plainError: string
}
const OPS: Op[] = [
  {
    name: 'createAssignment', mock: mocks.create, trigger: addAssignment,
    msg: 'Add failed — check your connection and try again. The assignment may already be added.',
    label: 'post-inspections:assignment-create', plainError: 'That post already has an assignment for this shift.',
  },
  {
    name: 'updateAssignment', mock: mocks.update, trigger: toggleActive,
    msg: 'Update failed — check your connection and try again. The change may already be saved.',
    label: 'post-inspections:assignment-update', plainError: 'Required checks must be between 0 and 500.',
  },
  {
    name: 'deleteAssignment', mock: mocks.del, trigger: clickDelete,
    msg: 'Delete failed — check your connection and try again. The assignment may already be deleted.',
    label: 'post-inspections:assignment-delete', plainError: 'Assignment not found',
  },
]

for (const op of OPS) {
  describe(`AssignmentsEditor ${op.name} — one render per click`, () => {
    it('success: refresh x1, no error toast', async () => {
      op.mock.mockResolvedValue({ ok: true })
      renderEditor()
      await op.trigger()
      await waitFor(() => expect(op.mock).toHaveBeenCalledTimes(1))
      await settled()
      await waitFor(() => expect(mocks.refresh).toHaveBeenCalledTimes(1))
      expect(mocks.toastError).not.toHaveBeenCalled()
    })

    it('returned { error } (non-W, nothing written): error toast, refresh x0', async () => {
      op.mock.mockResolvedValue({ error: op.plainError })
      renderEditor()
      await op.trigger()
      await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith(op.plainError))
      await settled()
      expect(mocks.refresh).not.toHaveBeenCalled()
    })

    it('rejects: PR B message (no raw text), breadcrumb, refresh x1, controls re-enabled', async () => {
      op.mock.mockRejectedValue(new Error('socket hang up'))
      renderEditor()
      await op.trigger()
      await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith(op.msg))
      expect(JSON.stringify(mocks.toastError.mock.calls)).not.toContain('socket hang up')
      expect(mocks.breadcrumb).toHaveBeenCalledWith('action.rejected', op.label)
      await settled()
      await waitFor(() => expect(mocks.refresh).toHaveBeenCalledTimes(1))
    })

    it('server unreachable (rejects, ping fails): no refresh, connection toast shown, the fixed text stays', async () => {
      ping.setReachable(false)
      op.mock.mockRejectedValue(new Error('socket hang up'))
      renderEditor()
      await op.trigger()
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

describe('AssignmentsEditor updateAssignment — stale conflict', () => {
  it('the flag, not the message text, decides the repaint: same message without stale: refresh x0', async () => {
    mocks.update.mockResolvedValue({ error: STALE })
    renderEditor()
    toggleActive()
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith(STALE))
    await settled()
    expect(mocks.refresh).not.toHaveBeenCalled()
  })

  it('returned { error, stale: true }: error toast + refresh x1 (row updated_at is stale)', async () => {
    mocks.update.mockResolvedValue({ error: STALE, stale: true })
    renderEditor()
    toggleActive()
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith(STALE))
    await settled()
    await waitFor(() => expect(mocks.refresh).toHaveBeenCalledTimes(1))
  })
})

describe('AssignmentsEditor coverage Save — a stale conflict closes the coverage editor', () => {
  it('the draft is dropped so the refreshed coverage shows (rerender with the other admin\'s change)', async () => {
    mocks.update.mockResolvedValue({ error: STALE, stale: true })
    const props = { detachmentId: 'det-1', quadrants: QUADRANTS, quadrantPosts: QPOSTS, posts: POSTS, canEdit: true }
    const { rerender } = render(<AssignmentsEditor {...props} assignments={[A1]} />)
    saveCoverage()
    await waitFor(() => expect(mocks.update).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByText('Covers all quadrants')).toBeNull())
    await settled()
    rerender(<AssignmentsEditor {...props}
      assignments={[{ ...A1, covers_all: false, quadrant_ids: ['q1'], updated_at: '2026-10-09T00:00:00Z' }]} />)
    expect(screen.getByText(/Covers: Tower 1/)).toBeInTheDocument()
    expect(screen.queryByText('Covers all quadrants')).toBeNull()
  })
})

describe('AssignmentsEditor — form state after a failed create / coverage save', () => {
  it('create: returned error keeps the add form open', async () => {
    mocks.create.mockResolvedValueOnce({ error: 'That post already has an assignment for this shift.' })
    renderEditor()
    addAssignment()
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalled())
    await settled()
    expect(screen.getByRole('button', { name: 'Add assignment' })).toBeInTheDocument()
  })

  it('create: a rejection keeps the add form open', async () => {
    mocks.create.mockRejectedValueOnce(new Error('socket hang up'))
    renderEditor()
    addAssignment()
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalled())
    await settled()
    expect(screen.getByRole('button', { name: 'Add assignment' })).toBeInTheDocument()
  })

  it('coverage Save: a returned error keeps the coverage editor open', async () => {
    mocks.update.mockResolvedValueOnce({ error: 'Pick at least one quadrant, or set coverage to All.' })
    renderEditor()
    saveCoverage()
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalled())
    await settled()
    expect(screen.getByText('Covers all quadrants')).toBeInTheDocument()
  })

  it('coverage Save: a rejection keeps the coverage editor open', async () => {
    mocks.update.mockRejectedValueOnce(new Error('socket hang up'))
    renderEditor()
    saveCoverage()
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalled())
    await settled()
    expect(screen.getByText('Covers all quadrants')).toBeInTheDocument()
  })
})
