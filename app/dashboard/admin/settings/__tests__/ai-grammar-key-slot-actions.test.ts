// The "use first" and rename actions of the Settings > AI Grammar > API accounts panel: same gates as the cap action
// (active account first, then super admin), validated server-side, audited with before/after.
import { describe, it, expect, vi, beforeEach } from 'vitest'

const requireSuperAdminAction = vi.hoisted(() => vi.fn())
const assertActiveAccount = vi.hoisted(() => vi.fn())
const setFirstSlot = vi.hoisted(() => vi.fn())
const setSlotLabel = vi.hoisted(() => vi.fn())
const logAuditEvent = vi.hoisted(() => vi.fn())
const revalidatePath = vi.hoisted(() => vi.fn())

vi.mock('next/cache', () => ({ revalidatePath }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSuperAdminAction, requireSettingsEditAction: vi.fn() }))
vi.mock('@/lib/ai-grammar/active', () => ({ assertActiveAccount }))
vi.mock('@/lib/ai-grammar/key-pool', async (orig) => ({ ...(await orig<typeof import('@/lib/ai-grammar/key-pool')>()), setFirstSlot, setSlotLabel }))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent,
  AUDIT_ACTIONS: { ai_grammar: { slot_first: 'ai_grammar.slot_first', slot_label: 'ai_grammar.slot_label' } },
  settings: {},
}))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({}) }))

import { saveAiGrammarSlotFirst, saveAiGrammarSlotLabel } from '../actions'

beforeEach(() => {
  vi.clearAllMocks()
  requireSuperAdminAction.mockResolvedValue({ ok: true, userId: 'super-1' })
  assertActiveAccount.mockResolvedValue({ ok: true, userId: 'super-1' })
  setFirstSlot.mockResolvedValue({ ok: true, before: [1, 2], after: [2, 1] })
  setSlotLabel.mockResolvedValue({ ok: true, before: 'Account 2', after: 'eaglewatch9002' })
})

describe.each([
  ['saveAiGrammarSlotFirst', () => saveAiGrammarSlotFirst(2), setFirstSlot],
  ['saveAiGrammarSlotLabel', () => saveAiGrammarSlotLabel(2, 'eaglewatch9002'), setSlotLabel],
] as const)('%s authorization', (_name, call, write) => {
  it('an inactive account is refused BEFORE requireSuperAdminAction is consulted', async () => {
    assertActiveAccount.mockResolvedValue({ ok: false, error: 'inactive' })
    expect(await call()).toEqual({ error: 'inactive' })
    expect(requireSuperAdminAction).not.toHaveBeenCalled()
    expect(write).not.toHaveBeenCalled()
  })
  it('refuses anyone who is not a super admin: nothing written, nothing audited', async () => {
    requireSuperAdminAction.mockResolvedValue({ ok: false, error: 'Forbidden — Super Admin only.' })
    expect(await call()).toEqual({ error: 'Forbidden — Super Admin only.' })
    expect(write).not.toHaveBeenCalled()
    expect(logAuditEvent).not.toHaveBeenCalled()
    expect(revalidatePath).not.toHaveBeenCalled()
  })
})

describe('saveAiGrammarSlotFirst', () => {
  it('writes, audits the order before and after, and revalidates the page', async () => {
    expect(await saveAiGrammarSlotFirst(2)).toEqual({ success: true })
    expect(setFirstSlot).toHaveBeenCalledWith(2, 'super-1')
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      action: 'ai_grammar.slot_first', resourceType: 'ai_grammar_key_slots', metadata: { slot: 2, before: [1, 2], after: [2, 1] },
    }))
    expect(revalidatePath).toHaveBeenCalledTimes(1)
  })
  it('rejects an unknown account without writing', async () => {
    expect(await saveAiGrammarSlotFirst(3)).toEqual({ error: 'Unknown account.' })
    expect(await saveAiGrammarSlotFirst(Number.NaN)).toEqual({ error: 'Unknown account.' })
    expect(setFirstSlot).not.toHaveBeenCalled()
  })
  it('a failed write is an error and is not audited', async () => {
    setFirstSlot.mockResolvedValue({ ok: false, error: 'Could not save the order. Try again in a moment.' })
    expect(await saveAiGrammarSlotFirst(2)).toEqual({ error: 'Could not save the order. Try again in a moment.' })
    expect(logAuditEvent).not.toHaveBeenCalled()
    expect(revalidatePath).not.toHaveBeenCalled()
  })
})

describe('saveAiGrammarSlotLabel', () => {
  it('writes, audits the name before and after, and revalidates the page', async () => {
    expect(await saveAiGrammarSlotLabel(2, '  eaglewatch9002 ')).toEqual({ success: true })
    expect(setSlotLabel).toHaveBeenCalledWith(2, '  eaglewatch9002 ', 'super-1')
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      action: 'ai_grammar.slot_label', resourceType: 'ai_grammar_key_slots', metadata: { slot: 2, before: 'Account 2', after: 'eaglewatch9002' },
    }))
    expect(revalidatePath).toHaveBeenCalledTimes(1)
  })
  it('rejects an unknown account without writing', async () => {
    expect(await saveAiGrammarSlotLabel(0, 'x')).toEqual({ error: 'Unknown account.' })
    expect(setSlotLabel).not.toHaveBeenCalled()
  })
  it('a rejected name (blank, over-long) is the fixed message and is not audited', async () => {
    setSlotLabel.mockResolvedValue({ ok: false, error: 'Enter a name of 1 to 40 characters.' })
    expect(await saveAiGrammarSlotLabel(1, '   ')).toEqual({ error: 'Enter a name of 1 to 40 characters.' })
    expect(logAuditEvent).not.toHaveBeenCalled()
    expect(revalidatePath).not.toHaveBeenCalled()
  })
})
