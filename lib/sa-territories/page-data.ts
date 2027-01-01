// lib/sa-territories/page-data.ts
//
// The one server gate + loader both Territories pages (McDonald's, Planet Sports) call, so their gates cannot drift apart.
import 'server-only'
import { canEditSection, canViewSection, getAdminAccess } from '@/lib/admin-rbac/access'
import { requireSaOrAdminPage } from '@/lib/auth'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import type { TerritoryClientConfig } from '@/lib/sa-territories/clients'
import { loadPickableSas, loadProposalData } from '@/lib/sa-territories/load-proposals'
import { loadTerritoryData, resolveTerritoryClientId } from '@/lib/sa-territories/load'
import { loadTerritoryRollup } from '@/lib/sa-territories/rollup'
import { loadStoreFacts } from '@/lib/sa-territories/store-facts'
import type { StoreFacts, TerritoryPageData, TerritoryRollup } from '@/lib/sa-territories/types'
import { createClient } from '@/lib/supabase/server'
import { isUuid } from '@/lib/uuid'
import type { ProposalEditorData } from '@/app/dashboard/reports/securityassistant/mcdonalds/territories/TerritoryClient'

/**
 * Gates the page (friendly role redirect via the SA-or-admin gate) and loads what it renders. The page itself
 * calls `await requireSectionViewPage('reports-sa')` BEFORE this, as its first statement (the section-gate ratchet in
 * lib/admin-rbac/__tests__/sa-pages-section-gate.test.ts reads the page source for it).
 * ?proposal= is read here (admin viewers only): it selects the proposal whose rows are loaded.
 */
export async function loadTerritoriesPage(
  client: TerritoryClientConfig,
  searchParams: Promise<Record<string, string | string[] | undefined>>,
): Promise<{
  data: TerritoryPageData
  proposalEditor: ProposalEditorData | null
  /** Still loading: the page hands it to the client so the map does not wait. Never rejects. */
  rollup: Promise<TerritoryRollup>
  /** Last inspection and today's sound-offs; still loading like the roll-up. Never rejects. */
  storeFacts: Promise<StoreFacts>
  /** Whether the store list may link to SA profiles / a detachment's page. False for non-admins. */
  canViewEmployees: boolean
  canViewDetachments: boolean
}> {
  // Friendly denial (supervisor following a link → home, not Forbidden); the gate's own role read also says who is viewing.
  const saAccess = await requireSaOrAdminPage()
  // Started only after the gates, and deliberately not awaited.
  const rollup = loadTerritoryRollup(client.key)

  // Proposal tooling is for admin viewers only, and only with edit rights on the SA reports section (the gate the actions
  // enforce): nobody else gets any proposal data in their payload.
  let proposalEditor: ProposalEditorData | null = null
  let homeTargetIds: ReadonlySet<string> | null = null
  const access = saAccess.isAdmin ? await getAdminAccess() : null
  if (access?.isAdmin && canEditSection(access, 'reports-sa')) {
    const raw = (await searchParams).proposal
    const wanted = typeof raw === 'string' && isUuid(raw) ? raw : null
    const supabase = await createClient()
    const clientId = await resolveTerritoryClientId(supabase, client.key)
    const [proposalData, sas] = await Promise.all([loadProposalData(supabase, clientId, wanted), loadPickableSas(supabase)])
    proposalEditor = {
      proposals: proposalData.proposals,
      selected: proposalData.selected,
      sas,
      // The create-employee link is shown only to someone who can use that form (the HR section gate its action applies).
      canCreateEmployee: canEditSection(access, 'human-resources'),
    }
    // Free SAs' home coordinates are for the editor's picks only (km, Suggest balance): never sent to anyone else (h23).
    homeTargetIds = new Set(sas.map((s) => s.employeeId))
  }

  const data = await loadTerritoryData({ userId: saAccess.userId, isAdminViewer: saAccess.isAdmin }, homeTargetIds, client.key)
  // Needs the store list, so it starts here; not awaited either.
  const storeFacts = loadStoreFacts(client, data.viewer, data.stores, getRequestTodayPHT())
  return {
    data,
    proposalEditor,
    rollup,
    storeFacts,
    canViewEmployees: canViewSection(access, 'human-resources'),
    canViewDetachments: canViewSection(access, 'clients'),
  }
}
