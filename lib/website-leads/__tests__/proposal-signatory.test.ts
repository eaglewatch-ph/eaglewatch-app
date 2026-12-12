import { describe, it, expect, vi, beforeEach } from 'vitest'

// Chainable stub for from('app_settings').select(...).in('key', [...]).
const state = vi.hoisted(() => ({
  result: { data: [] as Array<{ key: string; value: string | null }> | null, error: null as unknown },
  throwOnCreate: false,
  lastTable: '',
  lastKeys: [] as string[],
}))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => {
    if (state.throwOnCreate) throw new Error('SUPABASE_SERVICE_ROLE_KEY is not set')
    return {
      from: (table: string) => {
        state.lastTable = table
        return {
          select: () => ({
            in: (_col: string, keys: string[]) => {
              state.lastKeys = keys
              return Promise.resolve(state.result)
            },
          }),
        }
      },
    }
  },
}))

import {
  PROPOSAL_SIGNATORY_DEFAULT_TITLE,
  resolveProposalSignatory,
  stripHonorific,
} from '@/lib/website-leads/proposal-signatory'
import { getProposalSignatory } from '@/lib/website-leads/proposal-signatory-server'

function rows(map: Record<string, string | null>) {
  return Object.entries(map).map(([key, value]) => ({ key, value }))
}

describe('stripHonorific', () => {
  it.each([
    ['Mr. Alex Cruz', 'Alex Cruz'],
    ['Ms. Dana Reyes', 'Dana Reyes'],
    ['Mrs. Dana Reyes', 'Dana Reyes'],
    ['  mr. Alex Cruz ', 'Alex Cruz'],
    ['Mr Alex Cruz', 'Alex Cruz'],
    ['Alex Cruz', 'Alex Cruz'],
    ['Mrinal Cruz', 'Mrinal Cruz'],
    ['', ''],
  ])('%j → %j', (input, expected) => {
    expect(stripHonorific(input)).toBe(expected)
  })
})

describe('resolveProposalSignatory', () => {
  it('uses the proposal name and title settings when both are set', () => {
    expect(
      resolveProposalSignatory({
        proposal_signatory_name: 'Dana Reyes',
        proposal_signatory_title: 'Head of Sales',
        ddo_ops_manager_name: 'Mr. Alex Cruz',
      }),
    ).toEqual({ name: 'Dana Reyes', title: 'Head of Sales' })
  })

  it('falls back to the DDO operations-manager name with the honorific stripped', () => {
    expect(
      resolveProposalSignatory({ proposal_signatory_name: '   ', ddo_ops_manager_name: 'Mr. Alex Cruz' }),
    ).toEqual({ name: 'Alex Cruz', title: PROPOSAL_SIGNATORY_DEFAULT_TITLE })
  })

  it('returns a blank name when neither setting has a value, keeping the default title', () => {
    expect(resolveProposalSignatory({})).toEqual({ name: '', title: PROPOSAL_SIGNATORY_DEFAULT_TITLE })
    expect(
      resolveProposalSignatory({ proposal_signatory_name: null, ddo_ops_manager_name: ' ', proposal_signatory_title: '' }),
    ).toEqual({ name: '', title: PROPOSAL_SIGNATORY_DEFAULT_TITLE })
  })
})

describe('getProposalSignatory', () => {
  beforeEach(() => {
    state.result = { data: [], error: null }
    state.throwOnCreate = false
    state.lastTable = ''
    state.lastKeys = []
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  it('reads the three settings from app_settings', async () => {
    await getProposalSignatory()
    expect(state.lastTable).toBe('app_settings')
    expect(state.lastKeys.sort()).toEqual(
      ['ddo_ops_manager_name', 'proposal_signatory_name', 'proposal_signatory_title'].sort(),
    )
  })

  it('prefers proposal_signatory_name / _title when set', async () => {
    state.result = {
      data: rows({
        proposal_signatory_name: 'Dana Reyes',
        proposal_signatory_title: 'Head of Sales',
        ddo_ops_manager_name: 'Mr. Alex Cruz',
      }),
      error: null,
    }
    expect(await getProposalSignatory()).toEqual({ name: 'Dana Reyes', title: 'Head of Sales' })
  })

  it('falls back to the ops-manager name without its honorific, and the default title', async () => {
    state.result = {
      data: rows({ proposal_signatory_name: '', ddo_ops_manager_name: 'Ms. Dana Reyes' }),
      error: null,
    }
    expect(await getProposalSignatory()).toEqual({
      name: 'Dana Reyes',
      title: PROPOSAL_SIGNATORY_DEFAULT_TITLE,
    })
  })

  it('returns a blank name when both settings are blank or missing', async () => {
    state.result = { data: rows({ proposal_signatory_name: ' ', ddo_ops_manager_name: '' }), error: null }
    expect(await getProposalSignatory()).toEqual({ name: '', title: PROPOSAL_SIGNATORY_DEFAULT_TITLE })
    state.result = { data: null, error: null }
    expect(await getProposalSignatory()).toEqual({ name: '', title: PROPOSAL_SIGNATORY_DEFAULT_TITLE })
  })

  it('degrades to a blank name (does not throw) when the read fails or the client cannot be built', async () => {
    state.result = { data: null, error: { message: 'boom' } }
    expect(await getProposalSignatory()).toEqual({ name: '', title: PROPOSAL_SIGNATORY_DEFAULT_TITLE })
    state.throwOnCreate = true
    expect(await getProposalSignatory()).toEqual({ name: '', title: PROPOSAL_SIGNATORY_DEFAULT_TITLE })
  })
})
