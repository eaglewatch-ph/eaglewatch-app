// Settings > AI Grammar > API accounts: the "Use first" choice and the inline rename. Server actions are faked; the panel
// must follow the stored order and labels, lock while a write runs and show a fixed retry text when a call rejects.
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { KeyPoolView } from '@/lib/ai-grammar/key-pool'
import AiGrammarKeySlots from '../AiGrammarKeySlots'

const actions = vi.hoisted(() => ({
  saveAiGrammarSlotCap: vi.fn(), resetAiGrammarSlot: vi.fn(), saveAiGrammarSlotFirst: vi.fn(), saveAiGrammarSlotLabel: vi.fn(),
}))
vi.mock('../actions', () => actions)
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }))
vi.mock('sonner', () => ({ toast }))
const safeRefresh = vi.hoisted(() => vi.fn(async () => 'refreshed'))
const noteServerReached = vi.hoisted(() => vi.fn(() => false))
vi.mock('@/lib/ui/safe-refresh', () => ({ useSafeRefresh: () => safeRefresh, noteServerReached }))
const breadcrumb = vi.hoisted(() => vi.fn())
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: breadcrumb }))

const slot = (n: 1 | 2, label: string): KeyPoolView['slots'][number] => ({
  slot: n, label, capUsd: 200, spendUsd: 10, enabled: true, configured: true, status: 'active', exhaustedReason: null, monthResetsOn: null,
})
function view(order: [1, 2] | [2, 1]): KeyPoolView {
  return { enabled: true, monthPht: '2026-11', slots: [slot(1, 'Personal'), slot(2, 'eaglewatch9002')], order, pick: { slot: order[0] } }
}

// The editor's own Save (the cap rows have Save buttons too).
const editorSave = () => within(screen.getByRole('textbox', { name: /New name for/ }).closest('form') as HTMLElement).getByRole('button', { name: 'Save' }) as HTMLButtonElement

beforeEach(() => {
  vi.clearAllMocks()
  noteServerReached.mockReturnValue(false)
  actions.saveAiGrammarSlotFirst.mockResolvedValue({ success: true })
  actions.saveAiGrammarSlotLabel.mockResolvedValue({ success: true })
})
afterEach(() => { cleanup() })

describe('AiGrammarKeySlots — order and names', () => {
  it('the copy and the list follow the stored order and labels', () => {
    render(<AiGrammarKeySlots view={view([2, 1])} />)
    expect(screen.getByText(/uses eaglewatch9002 until it reaches its monthly cap, then switches to Personal/)).toBeTruthy()
    const items = screen.getAllByRole('listitem')
    expect(items[0].textContent).toContain('eaglewatch9002')
    expect(items[0].textContent).toContain('used first')
    expect(items[1].textContent).toContain('Personal')
    expect(items[1].textContent).toContain('fallback')
    expect(screen.getByRole('radio', { name: 'eaglewatch9002' }).getAttribute('aria-checked')).toBe('true')
    expect(screen.getByRole('radio', { name: 'Personal' }).getAttribute('aria-checked')).toBe('false')
  })

  it('choosing the other account saves it; choosing the one already first does nothing', async () => {
    const user = userEvent.setup()
    render(<AiGrammarKeySlots view={view([1, 2])} />)
    await user.click(screen.getByRole('radio', { name: 'Personal' }))
    expect(actions.saveAiGrammarSlotFirst).not.toHaveBeenCalled()
    await user.click(screen.getByRole('radio', { name: 'eaglewatch9002' }))
    expect(actions.saveAiGrammarSlotFirst).toHaveBeenCalledWith(2)
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Order saved.'))
  })

  it('a refused order change shows the server message and keeps the controls usable', async () => {
    actions.saveAiGrammarSlotFirst.mockResolvedValue({ error: 'Forbidden — Super Admin only.' })
    const user = userEvent.setup()
    render(<AiGrammarKeySlots view={view([1, 2])} />)
    await user.click(screen.getByRole('radio', { name: 'eaglewatch9002' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Forbidden — Super Admin only.'))
    expect((screen.getByRole('radio', { name: 'Personal' }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('a rejected call shows the fixed retry text, leaves a breadcrumb and refreshes once', async () => {
    actions.saveAiGrammarSlotFirst.mockRejectedValue(new Error('secret stack detail'))
    const user = userEvent.setup()
    render(<AiGrammarKeySlots view={view([1, 2])} />)
    await user.click(screen.getByRole('radio', { name: 'eaglewatch9002' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1))
    const text = toast.error.mock.calls[0][0] as string
    expect(text).toMatch(/try again/i)
    expect(text).not.toContain('secret')
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'ai-grammar-accounts:first')
    expect(safeRefresh).toHaveBeenCalledTimes(1)
  })

  it('rename: pencil opens an input, Save sends the trimmed name and closes the editor', async () => {
    const user = userEvent.setup()
    render(<AiGrammarKeySlots view={view([1, 2])} />)
    await user.click(screen.getByRole('button', { name: 'Rename eaglewatch9002' }))
    const input = screen.getByRole('textbox', { name: 'New name for eaglewatch9002' }) as HTMLInputElement
    expect(input.value).toBe('eaglewatch9002')
    await user.clear(input)
    await user.type(input, '  Work account ')
    await user.click(editorSave())
    expect(actions.saveAiGrammarSlotLabel).toHaveBeenCalledWith(2, 'Work account')
    await waitFor(() => expect(screen.queryByRole('textbox', { name: /New name for/ })).toBeNull())
    expect(toast.success).toHaveBeenCalledWith('Name saved.')
  })

  it('rename: Escape and Cancel dismiss without saving; an unchanged name does not call the server', async () => {
    const user = userEvent.setup()
    render(<AiGrammarKeySlots view={view([1, 2])} />)
    await user.click(screen.getByRole('button', { name: 'Rename Personal' }))
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('textbox', { name: /New name for/ })).toBeNull()
    await user.click(screen.getByRole('button', { name: 'Rename Personal' }))
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('textbox', { name: /New name for/ })).toBeNull()
    await user.click(screen.getByRole('button', { name: 'Rename Personal' }))
    await user.click(editorSave())
    expect(actions.saveAiGrammarSlotLabel).not.toHaveBeenCalled()
    expect(screen.queryByRole('textbox', { name: /New name for/ })).toBeNull()
  })

  it('rename: a blank name cannot be saved; a server refusal keeps the editor open with the message', async () => {
    actions.saveAiGrammarSlotLabel.mockResolvedValue({ error: 'The other account already has that name.' })
    const user = userEvent.setup()
    render(<AiGrammarKeySlots view={view([1, 2])} />)
    await user.click(screen.getByRole('button', { name: 'Rename Personal' }))
    const input = screen.getByRole('textbox', { name: 'New name for Personal' })
    await user.clear(input)
    expect((editorSave()).disabled).toBe(true)
    await user.type(input, 'eaglewatch9002')
    await user.click(editorSave())
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('The other account already has that name.'))
    expect(screen.getByRole('textbox', { name: 'New name for Personal' })).toBeTruthy()
  })
})
