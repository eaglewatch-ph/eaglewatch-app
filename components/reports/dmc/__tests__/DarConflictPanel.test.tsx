import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor, within } from '@testing-library/react'
import { toast } from '@/__tests__/helpers/sonner-mock'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
const resolveDarConflict = vi.fn()
vi.mock('@/lib/dmc/resolve-conflict', () => ({
  resolveDarConflict: (...a: unknown[]) => resolveDarConflict(...a),
}))

import DarConflictPanel from '../DarConflictPanel'
import type { DarConflictView, ResolutionLite } from '@/lib/dmc/dar-source'
import { formatPhtTimeIso } from '@/lib/datetime/pht'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'

const onClose = vi.fn()
const TOKEN = {
  cell_updated_at: '2026-10-08T01:02:03.123456+00:00',
  start_at: '2026-10-08T00:00:00Z', end_at: '2026-10-08T12:00:00Z', is_day_off: false, hours: 12,
}
const DAR_OUT = '2026-10-08T04:00:00Z'

function makeView(over: Partial<Omit<DarConflictView, 'soundoff'>> & { soundoff?: Partial<DarConflictView['soundoff']> } = {}): DarConflictView {
  const { soundoff, ...rest } = over
  return {
    guardId: 'g1', workDate: '2026-10-08', detachmentId: 'd1', darEntryId: 'dar1',
    dar: { status: 'present', timeIn: '2026-10-08T00:00:00Z', timeOut: DAR_OUT, hours: 12 },
    soundoff: {
      guardId: 'g1', guardName: 'Maria Santos', workDate: '2026-10-08', detachmentId: 'd1',
      startAt: '2026-10-08T00:00:00Z', endAt: '2026-10-08T12:00:00Z', hours: 12, isDayOff: false,
      darClaims: 1, darEntryId: 'dar1', darDetachmentId: 'd1', darDrafts: 0, ...soundoff,
    },
    fields: ['time_out'], open: true, blocked: null, token: TOKEN, history: [], cellEdited: false,
    ...rest,
  }
}
const target = (view = makeView(), over: Record<string, unknown> = {}) => ({
  view, guardName: 'Maria Santos', detachmentName: 'Main Gate', canResolve: true, darHref: '/dar/2026-10-08', ...over,
})
const renderIt = (t = target()) => render(<DarConflictPanel target={t} onClose={onClose} />)
const btn = (name: string) => screen.getByRole('button', { name })

beforeEach(() => { resolveDarConflict.mockResolvedValue({ ok: true }) })
afterEach(() => { cleanup(); vi.clearAllMocks() })

describe('DarConflictPanel layout', () => {
  it('1: shows the guard, the date, DAR / Sound-off columns and highlights only the differing rows', () => {
    renderIt()
    const dlg = screen.getByRole('dialog')
    expect(dlg).toHaveAttribute('aria-modal', 'true')
    expect(dlg).toHaveAccessibleName('Maria Santos')
    expect(dlg).toHaveTextContent('October 8, 2026')
    expect(screen.getByText('DAR')).toBeInTheDocument()
    expect(screen.getByText('Sound-off')).toBeInTheDocument()
    const diffs = Array.from(dlg.querySelectorAll('[data-diff="true"]')).map((n) => n.getAttribute('data-field'))
    expect(diffs).toEqual(['time_out'])
    const out = dlg.querySelector('[data-field="time_out"]')!
    expect(out).toHaveTextContent(formatPhtTimeIso(DAR_OUT))
    expect(out).toHaveTextContent(formatPhtTimeIso('2026-10-08T12:00:00Z'))
  })

  it('1: the sound-off hours row shows the DECLARED hours with the start→end span as a hint when they differ', () => {
    renderIt(target(makeView({ fields: ['hours'], soundoff: { hours: 12, endAt: '2026-10-08T12:30:00Z' } })))
    const row = screen.getByRole('dialog').querySelector('[data-field="hours"]')!
    expect(row).toHaveTextContent('12.0 h')
    expect(row).toHaveTextContent('start→end 12.5 h')
  })

  it('1: no span hint when declared hours equal the span', () => {
    renderIt()
    expect(screen.getByRole('dialog').querySelector('[data-field="hours"]')).not.toHaveTextContent('start→end')
  })

  it('1: a missing value prints a dash and a day-off sound-off reads "Day off"', () => {
    renderIt(target(makeView({
      dar: { status: 'present', timeIn: null, timeOut: null, hours: null }, fields: ['status'],
      soundoff: { isDayOff: true, startAt: null, endAt: null, hours: null },
    })))
    const dlg = screen.getByRole('dialog')
    expect(dlg.querySelector('[data-field="status"]')).toHaveTextContent('PresentDay off')
    expect(dlg.querySelector('[data-field="time_in"]')).toHaveTextContent('——')
  })

  it('1b: an hours-only conflict offers Keep DAR and Edit in DAR, never Use sound-off', () => {
    renderIt(target(makeView({ fields: ['hours'] })))
    expect(screen.getByText('Only the reported hours differ — fix them in the DAR, or keep the DAR.')).toBeInTheDocument()
    expect(btn('Keep DAR')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Use sound-off' })).toBeNull()
    expect(screen.getByRole('link', { name: 'Edit in DAR' })).toHaveAttribute('href', '/dar/2026-10-08')
  })

  it('1b: an hours-only conflict with no darHref has no Edit in DAR link', () => {
    renderIt(target(makeView({ fields: ['hours'] }), { darHref: null }))
    expect(screen.queryByRole('link', { name: 'Edit in DAR' })).toBeNull()
  })
})

describe('DarConflictPanel on the viewer\'s own record', () => {
  // FAILS IF an own-record cell still offers Keep DAR / Use sound-off (the server refuses them, OWN_DMC_RESOLVE_REFUSED) or blames the wrong role.
  it('hides the resolve controls and gives the own-record reason, not the "only the supervisor" sentence', () => {
    renderIt(target(makeView(), { ownRecord: true }))
    expect(screen.queryByRole('button', { name: 'Keep DAR' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Use sound-off' })).toBeNull()
    expect(screen.queryByLabelText(/Note/)).toBeNull()
    expect(screen.getByText(/your own time record/)).toBeInTheDocument()
    expect(screen.queryByText(/Only the site/)).toBeNull()
    expect(btn('Close')).toBeInTheDocument()
    // FAILS IF the own-record branch drops the DAR route: the DAR still accepts the viewer's own line in an open period.
    expect(screen.getByRole('link', { name: 'Open in DAR' })).toHaveAttribute('href', '/dar/2026-10-08')
  })
})

describe('DarConflictPanel actions', () => {
  it('2: Keep DAR calls the action with the identity, token and note, toasts and closes with refresh', async () => {
    renderIt()
    fireEvent.change(screen.getByLabelText(/Note/), { target: { value: ' called the guard ' } })
    fireEvent.click(btn('Keep DAR'))
    await waitFor(() => expect(onClose).toHaveBeenCalledWith(true))
    expect(resolveDarConflict).toHaveBeenCalledWith({
      guardId: 'g1', workDate: '2026-10-08', detachmentId: 'd1', darEntryId: 'dar1',
      choice: 'keep_dar', token: TOKEN, note: 'called the guard',
    })
    expect(toast.success).toHaveBeenCalledWith('Kept the DAR.')
  })

  it('2: an empty note goes as null', async () => {
    renderIt()
    fireEvent.click(btn('Keep DAR'))
    await waitFor(() => expect(onClose).toHaveBeenCalled())
    expect(resolveDarConflict.mock.calls[0][0].note).toBeNull()
  })

  it('3: Use sound-off is disabled with a hint for a start-only sound-off', () => {
    renderIt(target(makeView({ soundoff: { endAt: null, hours: null } })))
    expect(btn('Use sound-off')).toBeDisabled()
    expect(screen.getByText('The sound-off is incomplete — use the DAR to fix it.')).toBeInTheDocument()
  })

  it('3: Use sound-off works for a complete session', async () => {
    renderIt()
    expect(btn('Use sound-off')).toBeEnabled()
    fireEvent.click(btn('Use sound-off'))
    await waitFor(() => expect(onClose).toHaveBeenCalledWith(true))
    expect(resolveDarConflict.mock.calls[0][0].choice).toBe('use_soundoff')
    expect(toast.success).toHaveBeenCalledWith('DAR amended from the sound-off.')
  })

  it('4: a stale result toasts and closes with refresh', async () => {
    resolveDarConflict.mockResolvedValue({ error: 'This cell changed while you were looking — reloaded.', stale: true })
    renderIt()
    fireEvent.click(btn('Keep DAR'))
    await waitFor(() => expect(onClose).toHaveBeenCalledWith(true))
    expect(toast.error).toHaveBeenCalledWith('This cell changed while you were looking — reloaded.')
  })

  it('4: a plain error shows inline and the panel stays open', async () => {
    resolveDarConflict.mockResolvedValue({ error: 'Payroll period is closed for this date.' })
    renderIt()
    fireEvent.click(btn('Keep DAR'))
    expect(await screen.findByRole('alert')).toHaveTextContent('Payroll period is closed for this date.')
    expect(onClose).not.toHaveBeenCalled()
    expect(toast.error).not.toHaveBeenCalled()
    // The alert can paint one render before `busy` clears (CI flake 2026-10-13): wait for the button, don't race it.
    await waitFor(() => expect(btn('Keep DAR')).toBeEnabled())
  })

  it('4: a rejected action shows a generic inline error', async () => {
    resolveDarConflict.mockRejectedValue(new Error('network'))
    renderIt()
    fireEvent.click(btn('Keep DAR'))
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not resolve this cell. Try again.')
    expect(onClose).not.toHaveBeenCalled()
  })

  it('9: both buttons (and Close) are disabled while a resolve is pending', async () => {
    let finish!: (v: unknown) => void
    resolveDarConflict.mockReturnValue(new Promise((r) => { finish = r }))
    renderIt()
    fireEvent.click(btn('Keep DAR'))
    await waitFor(() => expect(btn('Keep DAR')).toBeDisabled())
    expect(btn('Use sound-off')).toBeDisabled()
    expect(btn('Close')).toBeDisabled()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(onClose).not.toHaveBeenCalled()
    finish({ ok: true })
    await waitFor(() => expect(onClose).toHaveBeenCalledWith(true))
  })
})

describe('DarConflictPanel gating', () => {
  it('5: without canResolve there are no resolve buttons and the reason is shown', () => {
    renderIt(target(makeView(), { canResolve: false }))
    expect(screen.queryByRole('button', { name: 'Keep DAR' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Use sound-off' })).toBeNull()
    expect(screen.getByText("Only the site's supervisor or an admin can resolve this day.")).toBeInTheDocument()
  })

  it('6: a multiple-DAR-entries block has no resolve buttons and links to the DAR', () => {
    renderIt(target(makeView({ blocked: 'multiple_dar_entries' })))
    expect(screen.queryByRole('button', { name: 'Keep DAR' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Use sound-off' })).toBeNull()
    expect(screen.getByText('This guard is on more than one DAR entry for this date. Fix it in the DAR first.')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Open in DAR' })).toHaveAttribute('href', '/dar/2026-10-08')
  })

  it('6: the block message still shows without a darHref, with no link', () => {
    renderIt(target(makeView({ blocked: 'multiple_dar_entries' }), { darHref: null }))
    expect(screen.queryByRole('link')).toBeNull()
    expect(screen.getByText(/more than one DAR entry/)).toBeInTheDocument()
  })
})

describe('DarConflictPanel dismissal', () => {
  it('7: Escape closes without refresh; a backdrop click does nothing', () => {
    renderIt()
    fireEvent.click(screen.getByRole('dialog').parentElement!)
    expect(onClose).not.toHaveBeenCalled()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledWith(false)
  })

  it('7: the Close button closes without refresh', () => {
    renderIt()
    fireEvent.click(btn('Close'))
    expect(onClose).toHaveBeenCalledWith(false)
  })
})

describe('DarConflictPanel history', () => {
  it('8: lists past resolutions newest first', () => {
    const dar = { status: 'present', timeIn: null, timeOut: null, hours: null }
    const so = { startAt: null, endAt: null, isDayOff: false, hours: null }
    const history: ResolutionLite[] = [
      { choice: 'use_soundoff', resolvedAt: '2026-10-06T02:00:00Z', resolvedByName: 'Old Sup', note: null, dar, soundoff: so },
      { choice: 'keep_dar', resolvedAt: '2026-10-07T02:00:00Z', resolvedByName: 'Sup Name', note: 'phoned the site', dar, soundoff: so },
    ]
    renderIt(target(makeView({ history })))
    const items = within(screen.getByRole('list')).getAllByRole('listitem')
    expect(items[0]).toHaveTextContent(`Kept the DAR · Sup Name · ${formatPhtDateTime('2026-10-07T02:00:00Z', 'medium')}`)
    expect(items[0]).toHaveTextContent('phoned the site')
    expect(items[1]).toHaveTextContent(`Used the sound-off · Old Sup · ${formatPhtDateTime('2026-10-06T02:00:00Z', 'medium')}`)
  })

  it('8: no history section when there is none', () => {
    renderIt()
    expect(screen.queryByRole('list')).toBeNull()
  })
})

describe('DarConflictPanel hours-gap warning (Decision 23)', () => {
  const WARN = 'The guard reported 12.0 h but sounded off 14.0 h apart. Using the sound-off copies the times, so the hours will still differ — you may need to fix them in the DAR.'

  it('10: warns when a complete session’s declared hours differ from its span by 30 minutes or more', () => {
    renderIt(target(makeView({ fields: ['time_out'], soundoff: { startAt: '2026-10-08T00:00:00Z', endAt: '2026-10-08T14:00:00Z', hours: 12 } })))
    expect(screen.getByText(WARN, { normalizer: (s) => s.replace(/\s+/g, ' ').trim() })).toBeInTheDocument()
  })

  it('10: is silent when they agree within 29 minutes', () => {
    renderIt(target(makeView({ soundoff: { endAt: '2026-10-08T12:29:00Z', hours: 12 } })))
    expect(screen.queryByText(/sounded off/)).toBeNull()
  })

  it('10: is shown at exactly 30 minutes', () => {
    renderIt(target(makeView({ soundoff: { endAt: '2026-10-08T12:30:00Z', hours: 12 } })))
    expect(screen.getByText(/sounded off 12.5 h apart/)).toBeInTheDocument()
  })
})

describe('DarConflictPanel accessibility and edge states', () => {
  it('compare grid is a table with column and row headers and a "(differs)" marker on differing rows only', () => {
    renderIt()
    const table = screen.getByRole('table', { name: 'DAR compared with the sound-off' })
    expect(within(table).getByRole('columnheader', { name: 'DAR' })).toBeInTheDocument()
    expect(within(table).getByRole('columnheader', { name: 'Sound-off' })).toBeInTheDocument()
    for (const label of ['Status', 'In', 'Out', 'Hours']) {
      expect(within(table).getByRole('rowheader', { name: label })).toBeInTheDocument()
    }
    expect(table.querySelector('[data-field="time_out"]')).toHaveTextContent('(differs)')
    expect(table.querySelector('[data-field="time_in"]')).not.toHaveTextContent('(differs)')
    expect(table.querySelectorAll('[data-diff="true"]')).toHaveLength(1)
  })

  it('13: the note textarea is disabled while a resolve is pending', async () => {
    resolveDarConflict.mockReturnValue(new Promise(() => {}))
    renderIt()
    expect(screen.getByLabelText(/Note/)).toBeEnabled()
    fireEvent.click(btn('Keep DAR'))
    await waitFor(() => expect(screen.getByLabelText(/Note/)).toBeDisabled())
  })

  it('8: a missing DAR entry id disables both buttons, explains, links to the DAR, and never calls the action', () => {
    renderIt(target(makeView({ darEntryId: null })))
    expect(screen.getByText('This cell cannot be resolved here — open the DAR.')).toBeInTheDocument()
    expect(btn('Keep DAR')).toBeDisabled()
    expect(btn('Use sound-off')).toBeDisabled()
    expect(screen.getByRole('link', { name: 'Open in DAR' })).toHaveAttribute('href', '/dar/2026-10-08')
    fireEvent.click(btn('Keep DAR'))
    expect(resolveDarConflict).not.toHaveBeenCalled()
  })

  it('8: a missing DAR entry id on an hours-only conflict keeps Edit in DAR and disables Keep DAR', () => {
    renderIt(target(makeView({ darEntryId: null, fields: ['hours'] })))
    expect(btn('Keep DAR')).toBeDisabled()
    expect(screen.getByRole('link', { name: 'Edit in DAR' })).toBeInTheDocument()
    expect(screen.getAllByRole('link')).toHaveLength(1)
  })

  it('13: hours-only with canResolve false offers no Edit in DAR', () => {
    renderIt(target(makeView({ fields: ['hours'] }), { canResolve: false }))
    expect(screen.queryByRole('link', { name: 'Edit in DAR' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Keep DAR' })).toBeNull()
  })

  it('10: focus moves into the dialog on open and returns to the opener on close', () => {
    const opener = document.createElement('button')
    document.body.appendChild(opener)
    opener.focus()
    const { unmount } = renderIt()
    expect(screen.getByRole('dialog')).toHaveFocus()
    unmount()
    expect(opener).toHaveFocus()
    opener.remove()
  })
})

// jsdom has no layout: offsetParent is always null, which use-focus-trap's
// visibility filter reads as "hidden". Stub it, as the other focus-trap tests do.
describe('DarConflictPanel Tab trap (#1470)', () => {
  const offsetDesc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetParent')
  beforeEach(() => {
    Object.defineProperty(HTMLElement.prototype, 'offsetParent', { configurable: true, get() { return this.parentNode } })
  })
  afterEach(() => {
    if (offsetDesc) Object.defineProperty(HTMLElement.prototype, 'offsetParent', offsetDesc)
  })
  const controls = () => Array.from(
    screen.getByRole('dialog').querySelectorAll<HTMLElement>('a[href], button:not([disabled]), textarea:not([disabled])'),
  )

  it('Tab on the last control wraps to the first; Shift+Tab on the first wraps to the last', () => {
    renderIt()
    const all = controls()
    expect(all.length).toBeGreaterThan(1)
    const first = all[0]
    const last = all[all.length - 1]
    expect(last).toBe(btn('Close'))
    last.focus()
    fireEvent.keyDown(last, { key: 'Tab' })
    expect(first).toHaveFocus()

    fireEvent.keyDown(first, { key: 'Tab', shiftKey: true })
    expect(last).toHaveFocus()
  })
})
