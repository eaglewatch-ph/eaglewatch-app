import { describe, it, expect, beforeEach, vi } from 'vitest'

// Page-level wiring (same style as ApprovedSection.ai-rates.test.tsx): the queue section asks reviewHint('uir_review') and
// threads the answer down to the client as aiReviewHint. The source-level check in uir-queue-ai-wiring.test.ts proves the text;
// this proves the rendered tree.
const hint = vi.hoisted(() => vi.fn())
vi.mock('@/lib/ai-grammar/review-hint', () => ({ reviewHint: (k: string) => hint(k) }))
const listIds = vi.hoisted(() => vi.fn())
vi.mock('@/lib/ai-grammar/pending', () => ({ listUirAiPendingIds: (...a: unknown[]) => listIds(...a) }))

// A thenable, chainable query builder: every method returns itself, awaiting yields an empty result.
const builder: any = new Proxy({}, {
  get: (_t, k) => (k === 'then'
    ? (res: (v: unknown) => void) => res({ data: [], count: 0, error: null })
    : () => builder),
})
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ from: () => builder, rpc: () => builder }) }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ from: () => builder }) }))
vi.mock('@/lib/auth', () => ({ requireSaOrAdminPage: async () => ({ isAdmin: true, roles: [], stores: [], storeIds: [], detachmentIds: [] }) }))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: async () => ({ isAdmin: true }), canEditSection: () => true }))
vi.mock('@/lib/uir/scope', async (orig) => ({
  ...(await orig<typeof import('@/lib/uir/scope')>()),
  resolveClientUirScopeChecked: async () => ({ ok: true, scope: ({ storeIds: [], clientDetachmentIdsAll: [], clientStoreIdsAll: [], detachmentIds: [], clientId: 'c1' }) }),
  applyUirClientFilter: (q: unknown) => q,
}))
vi.mock('@/lib/supabase/chunked-in', () => ({ selectAllInChunks: async () => [], selectInChunks: async () => [] }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-11-03', getRequestNow: () => Date.parse('2026-11-03T12:00:00+08:00') }))
vi.mock('@/components/nav/UirTabBar', () => ({ default: () => null }))
vi.mock('../../UirApprovalClient', () => ({ default: () => null }))

import UirQueueSection from '../QueueSection'
import UirApprovalClient from '../../UirApprovalClient'
import { UIR_SECTIONS } from '@/lib/uir/sections'

function findClient(node: any): any {
  if (!node || typeof node !== 'object') return null
  if (node.type === UirApprovalClient) return node
  const kids = node.props?.children
  for (const k of Array.isArray(kids) ? kids : [kids]) {
    const f = findClient(k)
    if (f) return f
  }
  return null
}
const run = async (sp: Record<string, string | string[] | undefined> = {}) => findClient(await UirQueueSection({
  searchParams: Promise.resolve(sp), section: UIR_SECTIONS.mcdonalds, tabBar: null,
}))

beforeEach(() => { hint.mockReset(); listIds.mockReset(); listIds.mockResolvedValue({ ok: true, ids: [] }) })

// MUTATION (performed once, then reverted): hard-code aiReviewHint={false} (or drop the prop) on <UirApprovalClient> in
// QueueSection.tsx -> the "true" case is red; hard-code true -> the "false" case is red.
describe('QueueSection hint wiring', () => {
  it("reviewHint('uir_review') true ⇒ the client gets aiReviewHint={true}", async () => {
    hint.mockResolvedValue(true)
    const client = await run()
    expect(client).not.toBeNull()
    expect(client.props.aiReviewHint).toBe(true)
    expect(hint).toHaveBeenCalledWith('uir_review')
  })
  it("reviewHint('uir_review') false ⇒ the client gets aiReviewHint={false}", async () => {
    hint.mockResolvedValue(false)
    const client = await run()
    expect(client.props.aiReviewHint).toBe(false)
  })
  it('the "AI suggestions" chip (?ai=1) only filters when the hint is on', async () => {
    hint.mockResolvedValue(false)
    expect((await run({ ai: '1' })).props.aiFilter).toBeFalsy()
    expect(listIds).not.toHaveBeenCalled()
    hint.mockResolvedValue(true)
    expect((await run({ ai: '1' })).props.aiFilter).toBeTruthy()
    expect(listIds).toHaveBeenCalledTimes(1)
  })
})
