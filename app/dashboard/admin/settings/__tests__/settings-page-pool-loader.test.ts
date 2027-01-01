// #2255: the settings page loader hands the AI Grammar tab `poolMode: poolEnabled()`. If that value were hard-wired, dropped or inverted,
// the two-account pool would show the wrong state to the super admin and nothing else would notice.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const getKeyPoolView = vi.hoisted(() => vi.fn())

// A chainable, awaitable stand-in for a Supabase query builder: any method returns the chain, awaiting it yields `result`.
const chain = (result: unknown): unknown => {
  const c: unknown = new Proxy({}, { get: (_t, k) => (k === 'then' ? (res: (v: unknown) => unknown) => res(result) : () => c) })
  return c
}
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: (table: string) =>
      chain(table === 'profiles' ? { data: { roles: ['super_admin'], status: 'active' }, error: null } : { data: [], count: 0, error: null }),
  }),
}))
vi.mock('@/lib/auth', () => ({ requireAdmin: async () => undefined, getAuthUser: async () => ({ id: 'u1' }) }))
// The count of sites without CI recipients filters on a contact column and is made with the server's client.
vi.mock('@/lib/supabase/admin', () => ({
  hasAdminClient: () => false,
  createAdminClient: () => ({ from: () => chain({ data: [], count: 0, error: null }) }),
}))
vi.mock('../impersonation-actions', () => ({ loadImpersonatableUsers: async () => [] }))
vi.mock('@/lib/employee-search', () => ({ getEmployeeById: async () => null }))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: async () => null, canEditSettings: () => true }))
vi.mock('@/lib/notifications/email-pause', () => ({ getEmailPauseState: async () => ({ paused: false, until: null }) }))
vi.mock('@/lib/signatures/resolve', () => ({ resolveSignatureMap: async () => ({}) }))
vi.mock('@/lib/ai-grammar/key-pool', () => ({ getKeyPoolView, labelsWithSlotNames: (labels: unknown) => labels }))
vi.mock('@/lib/ai-grammar/settings', () => ({
  getSeededSwitchKeys: async () => [],
  getPilotTesters: async () => ({ testers: [], unavailable: false }),
  getGrammarModes: async () => ({}),
  getGrammarUsageThisMonth: async () => ({}),
  getBudgetState: async () => ({}),
  getUnknownBatchesSummary: async () => [],
  getGrammarMetricsThisMonth: async () => ({}),
  getGrammarSpendHistory: async () => ({}),
  grammarConfigured: () => true,
}))
const SettingsForm = vi.hoisted(() => () => null)
vi.mock('../SettingsForm', () => ({ default: SettingsForm }))
vi.mock('../SettingsSectionTabs', () => ({ default: () => null }))

import SettingsPage from '../page'

type El = { type?: unknown; props?: { aiGrammar?: { poolMode?: boolean }; children?: unknown } }
const findForm = (node: unknown): El | null => {
  if (Array.isArray(node)) return node.map(findForm).find(Boolean) ?? null
  const el = node as El | null
  if (!el || typeof el !== 'object') return null
  return el.type === SettingsForm ? el : findForm(el.props?.children)
}
const loadAiGrammar = async () => {
  const form = findForm(await SettingsPage({ searchParams: Promise.resolve({}) }))
  expect(form).not.toBeNull()
  return form!.props!.aiGrammar!
}

const KEYS = ['ANTHROPIC_API_KEY', 'ANTHROPIC_API_KEY_2'] as const
const saved: Record<string, string | undefined> = {}
beforeEach(() => {
  for (const k of KEYS) saved[k] = process.env[k]
  getKeyPoolView.mockResolvedValue(null)
})
afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
  }
})

describe('settings page loader: AI Grammar pool flag', () => {
  it('two different keys (pool on) → poolMode true', async () => {
    process.env.ANTHROPIC_API_KEY = 'sk-test-one'
    process.env.ANTHROPIC_API_KEY_2 = 'sk-test-two'
    expect((await loadAiGrammar()).poolMode).toBe(true)
  })

  it('a missing second key (pool off) → poolMode false', async () => {
    process.env.ANTHROPIC_API_KEY = 'sk-test-one'
    delete process.env.ANTHROPIC_API_KEY_2
    expect((await loadAiGrammar()).poolMode).toBe(false)
  })
})
