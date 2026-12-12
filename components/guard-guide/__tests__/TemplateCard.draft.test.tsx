/**
 * @vitest-environment jsdom
 */
// Per-user draft of a template card (D2-a) and its progress state (D2-b).
// Admission comes from the session cookie via useSessionOwner; the cookie read is mocked here.
import { act } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { dialogBtn } from '@/__tests__/helpers/confirm-dialog'
import type { Template } from '@/lib/guard-guide/guard-guide'
import type { GuardProfile } from '@/lib/guard-guide/template-engine'
import type { LocalSession } from '@/lib/offline/local-session'

const session = vi.hoisted(() => ({ current: { kind: 'user', id: 'u1' } as LocalSession }))
vi.mock('@/lib/offline/local-session', () => ({ localSessionUser: () => session.current }))

import { TemplateCard } from '../TemplateCard'
import { TEMPLATE_DRAFT_TTL_MS, templateDraftKey, useTemplateDraft } from '@/lib/guard-guide/template-draft'
import { markSignedOutLatch, resetSignedOutLatchForTests } from '@/lib/offline/notices'
import { CONFIRM_DELAY_MS } from '@/lib/offline/use-session-owner'

const TEMPLATE: Template = {
  id: 'draft-format',
  title: 'Draft format',
  sendTo: ['supervisor', 'sic'],
  body: 'Guard Name:\nDate:\nTime:\nNote:\nShift: [Shift: DS|NS]',
}
const PROFILE: GuardProfile = {
  fullName: 'Test Guard One',
  supervisor: { name: 'SO Sample', e164: '+639001234567' },
  sic: { name: 'SIC Sample', e164: '+639001234568' },
}
const VERSION = '2026-11-12'
const KEY = templateDraftKey(TEMPLATE.id, VERSION, 'u1')

function card(viewerId: string | null = 'u1', template: Template = TEMPLATE) {
  return <TemplateCard template={template} profile={PROFILE} viewerId={viewerId ?? undefined} guideVersion={VERSION} />
}
const stored = () => {
  const raw = localStorage.getItem(KEY)
  return raw ? (JSON.parse(raw) as { savedAt: number; data: { values: Record<string, string>; opened: string[] } }) : null
}
async function flushDebounce() {
  await waitFor(() => expect(localStorage.getItem(KEY)).not.toBeNull(), { timeout: 2000 })
}

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  session.current = { kind: 'user', id: 'u1' }
})
afterEach(() => {
  resetSignedOutLatchForTests()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('TemplateCard draft', () => {
  it('restores what was typed after a remount, on the Fill in tab', async () => {
    const user = userEvent.setup()
    const first = render(card())
    await user.click(screen.getByRole('tab', { name: 'Fill in and send' }))
    await user.type(screen.getByLabelText('Note'), 'All quiet')
    await flushDebounce()
    first.unmount()

    render(card())
    expect(await screen.findByLabelText('Note')).toHaveValue('All quiet')
    expect(screen.getByRole('tab', { name: 'Fill in and send' })).toHaveAttribute('aria-selected', 'true')
  })

  it('saves only the fields the guard edited, under the viewer own key', async () => {
    const user = userEvent.setup()
    render(card())
    await user.click(screen.getByRole('tab', { name: 'Fill in and send' }))
    await user.type(screen.getByLabelText('Note'), 'x')
    await flushDebounce()
    expect(Object.values(stored()!.data.values)).toEqual(['x']) // autofilled name, date and time were never touched
    expect(Object.keys(localStorage)).toEqual([KEY])
    expect(KEY).toContain(':u1')
  })

  it('keeps an edited time exactly as typed and re-fills an untouched one from the clock', async () => {
    const user = userEvent.setup()
    const first = render(card())
    await user.click(screen.getByRole('tab', { name: 'Fill in and send' }))
    await user.clear(screen.getByLabelText('Time'))
    await user.type(screen.getByLabelText('Time'), '0123')
    await flushDebounce()
    first.unmount()

    render(card())
    expect(await screen.findByLabelText('Time')).toHaveValue('0123')
    // the guard never touched Guard Name: it is re-filled from the profile, not stored
    expect(screen.getByLabelText('Guard Name')).toHaveValue('Test Guard One')
    expect(Object.keys(stored()!.data.values)).toHaveLength(1)
  })

  it('pre-selects the prefix from the profile, and a choice the guard made in a draft wins over it', async () => {
    const user = userEvent.setup()
    const t: Template = { ...TEMPLATE, body: '[Prefix: SG|LG] [Surname] arrived' }
    const withPrefix = (
      <TemplateCard template={t} profile={{ surname: 'Dela Cruz', prefix: 'LG' }} viewerId="u1" guideVersion={VERSION} />
    )
    const first = render(withPrefix)
    await user.click(screen.getByRole('tab', { name: 'Fill in and send' }))
    expect(screen.getByRole('button', { name: 'LG' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: 'SG' })).toHaveAttribute('aria-pressed', 'false')
    await user.click(screen.getByRole('button', { name: 'SG' }))
    await waitFor(() => expect(stored()?.data.values).toEqual({ 'l0-0': 'SG' }), { timeout: 2000 })
    first.unmount()

    render(withPrefix)
    expect(await screen.findByRole('button', { name: 'SG' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: 'LG' })).toHaveAttribute('aria-pressed', 'false')
  })

  it('does nothing without a viewerId: no restore, no write', async () => {
    localStorage.setItem(KEY, JSON.stringify({ v: 1, savedAt: Date.now(), data: { values: { 'l3-0': 'secret' }, opened: [] } }))
    const setItem = vi.spyOn(Storage.prototype, 'setItem')
    const user = userEvent.setup()
    render(card(null))
    await user.click(screen.getByRole('tab', { name: 'Fill in and send' }))
    expect(screen.getByLabelText('Note')).toHaveValue('')
    await user.type(screen.getByLabelText('Note'), 'typed')
    await new Promise((r) => setTimeout(r, 700))
    expect(setItem).not.toHaveBeenCalled()
  })

  it('does not admit another user: their key is neither read nor written', async () => {
    session.current = { kind: 'user', id: 'someone-else' }
    localStorage.setItem(KEY, JSON.stringify({ v: 1, savedAt: Date.now(), data: { values: { 'l3-0': 'secret' }, opened: [] } }))
    const before = localStorage.getItem(KEY)
    const user = userEvent.setup()
    render(card('u1'))
    await user.click(screen.getByRole('tab', { name: 'Fill in and send' }))
    expect(screen.getByLabelText('Note')).toHaveValue('')
    await user.type(screen.getByLabelText('Note'), 'typed')
    await new Promise((r) => setTimeout(r, 700))
    expect(localStorage.getItem(KEY)).toBe(before)
    expect(Object.keys(localStorage)).toEqual([KEY])
  })

  it('clears the card when admission stops for good (a confirmed non-match), writes nothing, and restores when it returns', async () => {
    const user = userEvent.setup()
    render(card())
    await user.click(screen.getByRole('tab', { name: 'Fill in and send' }))
    await user.type(screen.getByLabelText('Note'), 'private words')
    await flushDebounce()
    const saved = localStorage.getItem(KEY)

    session.current = { kind: 'user', id: 'someone-else' }
    await act(async () => {
      window.dispatchEvent(new Event('focus'))
    })
    // the second read, CONFIRM_DELAY_MS later, closes it
    await waitFor(() => expect(screen.queryByLabelText('Note')).toBeNull(), { timeout: CONFIRM_DELAY_MS + 1500 })
    expect(screen.queryByText(/private words/)).toBeNull()
    expect(screen.getByRole('tab', { name: 'Blank format' })).toHaveAttribute('aria-selected', 'true')
    await new Promise((r) => setTimeout(r, 700))
    expect(localStorage.getItem(KEY)).toBe(saved) // untouched, still the owner's

    session.current = { kind: 'user', id: 'u1' }
    await act(async () => {
      window.dispatchEvent(new Event('focus'))
    })
    expect(await screen.findByLabelText('Note')).toHaveValue('private words')
  })

  it('clears the card at once on a latched sign-out (no covered stage), and writes nothing', async () => {
    const user = userEvent.setup()
    render(card())
    await user.click(screen.getByRole('tab', { name: 'Fill in and send' }))
    await user.type(screen.getByLabelText('Note'), 'private words') // inside the debounce window: not saved yet
    await act(async () => {
      markSignedOutLatch('u1', null, 'attempt-1')
    })
    expect(screen.queryByLabelText('Note')).toBeNull()
    expect(screen.queryByText(/private words/)).toBeNull()
    expect(screen.getByRole('tab', { name: 'Blank format' })).toHaveAttribute('aria-selected', 'true')
    await new Promise((r) => setTimeout(r, 700))
    expect(localStorage.getItem(KEY)).toBeNull() // the pending save was dropped, not flushed
  })
})

describe('TemplateCard draft: a doubtful (covered) session read', () => {
  const blur = (id: string) => {
    session.current = { kind: 'user', id }
    return act(async () => {
      window.dispatchEvent(new Event('focus'))
    })
  }
  const note = () => screen.getByLabelText('Note') as HTMLInputElement
  const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })

  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  async function typeNote(text: string) {
    fireEvent.click(screen.getByRole('tab', { name: 'Fill in and send' }))
    fireEvent.change(note(), { target: { value: text } })
  }

  it('covered then open again: hides and freezes the card, keeps what was typed, and the pending save lands', async () => {
    render(card())
    await advance(0)
    await typeNote('half typed')
    await advance(450) // 50 ms short of the debounce
    await blur('someone-else')
    await advance(100) // the debounce would have fired here; covered, so nothing is written
    expect(localStorage.getItem(KEY)).toBeNull()
    const section = note().closest('section') as HTMLElement
    expect(section.hidden).toBe(true) // typed content is hidden while the read is doubtful
    expect(section.hasAttribute('inert')).toBe(true)
    expect(note().value).toBe('half typed') // but still mounted: state intact

    await blur('u1')
    expect(section.hidden).toBe(false)
    expect(section.hasAttribute('inert')).toBe(false)
    expect(note().value).toBe('half typed')
    await advance(600)
    expect(stored()?.data.values).toEqual({ 'l3-0': 'half typed' })
  })

  it('covered then confirmed closed: clears the card and never writes', async () => {
    render(card())
    await advance(0)
    await typeNote('private words')
    await blur('someone-else')
    expect(note().value).toBe('private words') // covered: still held
    await advance(CONFIRM_DELAY_MS + 50)
    expect(screen.queryByLabelText('Note')).toBeNull()
    expect(screen.queryByText(/private words/)).toBeNull()
    await advance(1000)
    expect(localStorage.getItem(KEY)).toBeNull()
  })

  it('Start over dialog is not actionable while covered: typed text and the stored draft stay; it returns on open', async () => {
    render(card())
    await advance(0)
    await typeNote('half typed')
    await advance(600)
    const saved = localStorage.getItem(KEY)
    expect(saved).not.toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Start over' }))
    // the dialog body is a lazy chunk: vi.waitFor polls with real time and ticks the fake clock
    await vi.waitFor(() => expect(screen.queryByText('Start over?')).not.toBeNull(), { timeout: 3000 })

    await blur('someone-else') // covered
    await advance(0)
    expect(screen.queryByText('Start over?')).toBeNull() // the portaled dialog must not outlive the hidden card
    expect(note().value).toBe('half typed')
    expect(localStorage.getItem(KEY)).toBe(saved)

    await blur('u1') // back to open: the pending question comes back, nothing was lost
    await advance(0)
    expect(note().value).toBe('half typed')
    expect(screen.queryByText('Start over?')).not.toBeNull()
    expect(localStorage.getItem(KEY)).toBe(saved)
  })

  it('clear() refuses while covered and leaves the stored draft untouched', async () => {
    localStorage.setItem(KEY, JSON.stringify({ v: 1, savedAt: Date.now(), data: { values: { 'l3-0': 'kept' }, opened: [] } }))
    const saved = localStorage.getItem(KEY)
    let api: ReturnType<typeof useTemplateDraft> | null = null
    function Harness() {
      api = useTemplateDraft({
        viewerId: 'u1',
        guideVersion: VERSION,
        templateId: TEMPLATE.id,
        fieldIds: ['l3-0'],
        recipientIds: [],
        snapshot: { values: { 'l3-0': 'kept' }, opened: [] }, // typed already: the restore leaves it alone
        onRestore: () => {},
        onDrop: () => {},
      })
      return null
    }
    render(<Harness />)
    await advance(0)
    await blur('someone-else')
    expect(api!.covered).toBe(true)
    api!.clear()
    expect(localStorage.getItem(KEY)).toBe(saved)

    await blur('u1')
    expect(api!.covered).toBe(false)
    api!.clear()
    expect(localStorage.getItem(KEY)).toBeNull() // open: clear still works
  })
})

describe('TemplateCard draft (more)', () => {
  it('refuses a draft older than 12 hours and deletes it', async () => {
    localStorage.setItem(
      KEY,
      JSON.stringify({ v: 1, savedAt: Date.now() - TEMPLATE_DRAFT_TTL_MS - 60_000, data: { values: { 'l3-0': 'stale' }, opened: [] } }),
    )
    const user = userEvent.setup()
    render(card())
    await user.click(screen.getByRole('tab', { name: 'Fill in and send' }))
    expect(screen.getByLabelText('Note')).toHaveValue('')
    expect(localStorage.getItem(KEY)).toBeNull()
  })

  it('restoring alone does not rewrite the draft (the 12 h clock is not extended by a look)', async () => {
    const savedAt = Date.now() - 60 * 60 * 1000
    localStorage.setItem(KEY, JSON.stringify({ v: 1, savedAt, data: { values: { 'l3-0': 'kept' }, opened: [] } }))
    render(card())
    expect(await screen.findByLabelText('Note')).toHaveValue('kept')
    await new Promise((r) => setTimeout(r, 700))
    expect(stored()!.savedAt).toBe(savedAt)
  })

  it('Start over deletes the draft; sending (the Text link) does not', async () => {
    const user = userEvent.setup()
    render(card())
    await user.click(screen.getByRole('tab', { name: 'Fill in and send' }))
    await user.type(screen.getByLabelText('Note'), 'keep me')
    const link = screen.getByRole('link', { name: /^Text Supervisor/ })
    link.addEventListener('click', (e) => e.preventDefault())
    await user.click(link)
    await waitFor(() => expect(stored()?.data.opened).toEqual(['supervisor']), { timeout: 2000 })
    expect(stored()!.data.values['l3-0']).toBe('keep me')

    await user.click(screen.getByRole('button', { name: 'Start over' }))
    await user.click(await dialogBtn('Start over'))
    await waitFor(() => expect(localStorage.getItem(KEY)).toBeNull())
    await new Promise((r) => setTimeout(r, 700))
    expect(localStorage.getItem(KEY)).toBeNull()
  })

  it('restores the Opened progress', async () => {
    localStorage.setItem(KEY, JSON.stringify({ v: 1, savedAt: Date.now(), data: { values: {}, opened: ['supervisor'] } }))
    render(card())
    expect(await screen.findByRole('link', { name: /Text Supervisor.*· Opened ✓/ })).toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent('Opened 1 of 2. Next: Text SIC (SIC Sample).')
  })

  it('ignores malformed storage and ids that are not in this template', async () => {
    localStorage.setItem(KEY, '{not json')
    const a = render(card())
    expect(screen.getByRole('tab', { name: 'Blank format' })).toHaveAttribute('aria-selected', 'true')
    a.unmount()
    localStorage.setItem(KEY, JSON.stringify({ v: 1, savedAt: Date.now(), data: { values: { nope: 'x', 'l3-0': 5 }, opened: ['payroll', 7] } }))
    render(card())
    expect(screen.getByRole('tab', { name: 'Blank format' })).toHaveAttribute('aria-selected', 'true')
  })

  it('still works, silently, when storage throws', async () => {
    const consoleSpies = (['log', 'info', 'warn', 'error'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}))
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked')
    })
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota')
    })
    vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => {
      throw new Error('blocked')
    })
    const user = userEvent.setup()
    render(card())
    await user.click(screen.getByRole('tab', { name: 'Fill in and send' }))
    await user.type(screen.getByLabelText('Note'), 'still here')
    await new Promise((r) => setTimeout(r, 700))
    expect(screen.getByLabelText('Note')).toHaveValue('still here')
    expect(screen.queryByRole('alert')).toBeNull()
    for (const s of consoleSpies) expect(s).not.toHaveBeenCalled()
  })

  it('writes only to the viewer key, and never to fetch, console, cookies or sessionStorage', async () => {
    const fetchSpy = vi.fn(async () => new Response('{}'))
    vi.stubGlobal('fetch', fetchSpy)
    const consoleSpies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}))
    const setItem = vi.spyOn(Storage.prototype, 'setItem')
    const user = userEvent.setup()
    render(card())
    await user.click(screen.getByRole('tab', { name: 'Fill in and send' }))
    await user.type(screen.getByLabelText('Note'), 'SENTINEL-7f3a91')
    await flushDebounce()
    expect(setItem.mock.calls.every(([k]) => k === KEY)).toBe(true)
    expect(Object.keys(localStorage)).toEqual([KEY])
    expect(sessionStorage.length).toBe(0)
    expect(document.cookie).toBe('')
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(JSON.stringify(consoleSpies.map((s) => s.mock.calls))).not.toContain('SENTINEL')
  })
})
