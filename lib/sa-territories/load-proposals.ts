// Read side of the SA territory proposals (PR B). Call it only AFTER the page gates, for an ADMIN viewer.
//
// The proposal tables are SELECT-able by `authenticated` under an admin-tier RLS policy, so these reads use the
// viewer's own session client (a non-admin would simply get zero rows). Rows are shaped for `overlayProposal`
// (lib/sa-territories/proposals.ts). Failures log a code only and surface a fixed retry message.
import 'server-only'
import { fetchAllRows, FetchAllRowsError } from '@/lib/dashboard/fetch-all-rows'
import { PERMANENT_OUT_STATUS_IN_LIST } from '@/lib/employee-statuses'
import type { ProposalRow } from './proposals'
import type { ProposalSummary, TerritorySa } from './types'

/** One `sa_territory_proposals` row as PostgREST returns it. */
export interface ProposalDbRow {
  id: string
  client_id: string
  name: string
  note: string | null
  status: string
  created_at: string | null
  updated_at: string | null
}

/** One `sa_territory_proposal_rows` row as PostgREST returns it. */
export interface ProposalRowDbRow {
  detachment_id: string
  proposed_employee_id: string | null
  proposed_sa_label: string | null
  base_employee_ids: string[] | null
}

export const PROPOSAL_LOAD_ERROR = 'Could not load the proposals. Please try again.'

const STATUSES = new Set(['draft', 'applied', 'discarded'])

export function shapeProposalSummary(r: ProposalDbRow): ProposalSummary {
  return {
    id: r.id,
    clientId: r.client_id,
    name: r.name,
    note: r.note ?? null,
    status: STATUSES.has(r.status) ? (r.status as ProposalSummary['status']) : 'draft',
    createdAt: r.created_at ?? null,
    updatedAt: r.updated_at ?? null,
  }
}

export function shapeProposalRow(r: ProposalRowDbRow): ProposalRow {
  return {
    detachmentId: r.detachment_id,
    proposedEmployeeId: r.proposed_employee_id ?? null,
    proposedSaLabel: r.proposed_sa_label ?? null,
    baseEmployeeIds: Array.isArray(r.base_employee_ids) ? [...r.base_employee_ids] : [],
  }
}

function logReadFailure(stage: string, e: unknown): void {
  const code = e instanceof FetchAllRowsError ? e.code : undefined
  console.error('[sa-territories] proposal read failed', { kind: stage, code: code ?? 'unknown' })
}

/** The client's draft proposals, most recently touched first. Throws the fixed retry message on a failed read. */
export async function loadDraftProposals(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- structural Supabase client (repo pattern at the typed-Database boundary)
  supabase: any,
  clientId: string,
): Promise<ProposalSummary[]> {
  try {
    const rows = await fetchAllRows<ProposalDbRow>(
      () =>
        supabase
          .from('sa_territory_proposals')
          .select('id, client_id, name, note, status, created_at, updated_at')
          .eq('client_id', clientId)
          .eq('status', 'draft')
          .order('updated_at', { ascending: false }),
      1000,
      { tiebreak: 'id' },
    )
    return rows.map(shapeProposalSummary)
  } catch (e) {
    logReadFailure('proposals', e)
    throw new Error(PROPOSAL_LOAD_ERROR)
  }
}

/** Every row of one proposal, stable order by store. Throws the fixed retry message on a failed read. */
export async function loadProposalRows(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- as above
  supabase: any,
  proposalId: string,
): Promise<ProposalRow[]> {
  try {
    const rows = await fetchAllRows<ProposalRowDbRow>(
      () =>
        supabase
          .from('sa_territory_proposal_rows')
          .select('detachment_id, proposed_employee_id, proposed_sa_label, base_employee_ids')
          .eq('proposal_id', proposalId),
      1000,
      { tiebreak: 'detachment_id' },
    )
    return rows.map(shapeProposalRow)
  } catch (e) {
    logReadFailure('proposal_rows', e)
    throw new Error(PROPOSAL_LOAD_ERROR)
  }
}

export interface TerritoryProposalData {
  /** The client's drafts, most recently touched first. */
  proposals: ProposalSummary[]
  /** The selected draft and its rows; null when nothing is selected or the id is not one of `proposals`. */
  selected: { proposal: ProposalSummary; rows: ProposalRow[] } | null
}

/**
 * The admin's draft proposals for a client plus the selected one's rows. `selectedId` (from `?proposal=`) is honoured
 * only when it names one of the listed drafts, so a forged, discarded or other-client id selects nothing.
 */
export async function loadProposalData(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- as above
  supabase: any,
  clientId: string,
  selectedId: string | null,
): Promise<TerritoryProposalData> {
  const proposals = await loadDraftProposals(supabase, clientId)
  const proposal = selectedId ? proposals.find((p) => p.id === selectedId) : undefined
  if (!proposal) return { proposals, selected: null }
  return { proposals, selected: { proposal, rows: await loadProposalRows(supabase, proposal.id) } }
}

/** An SA the editor may move stores to: id and name only (no home, no contact data). */
export type PickableSa = Pick<TerritorySa, 'employeeId' | 'name'>

interface PickableSaDbRow {
  id: string
  full_name: string | null
}

/**
 * Every SA who can take a store (employee_type 'sa', not permanently out: the same rule as the DB's target check), so the
 * editor can move a store to an SA who covers nothing yet. Admin viewers only; session client, name and id only.
 * Throws the fixed retry message on a failed read.
 */
export async function loadPickableSas(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- as above
  supabase: any,
): Promise<PickableSa[]> {
  try {
    const rows = await fetchAllRows<PickableSaDbRow>(
      () =>
        supabase
          .from('employees')
          .select('id, full_name')
          .eq('employee_type', 'sa')
          .not('status', 'in', PERMANENT_OUT_STATUS_IN_LIST)
          .order('full_name', { ascending: true }),
      1000,
      { tiebreak: 'id' },
    )
    return rows.map((r) => ({ employeeId: r.id, name: r.full_name?.trim() || 'Unknown SA' }))
  } catch (e) {
    logReadFailure('pickable_sas', e)
    throw new Error(PROPOSAL_LOAD_ERROR)
  }
}
