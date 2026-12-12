// What the SA approve step shows for one UIR (plan Task 10, spec 6.1): the McDo store it will go to, whether its type is
// held (needs a McDo type), the AI's suggestion, the rule's default status and the live type choices. Read-only, service
// role; the CALLER has already run the UIR access check. `null` = not a McDo UIR (no fields).
//
// Kept apart from approval.ts on purpose: approval.ts reaches the model (kick), and the model-call contract lists every
// module that does. The detail page imports this one, so it must not.
import 'server-only'

import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { createAdminClient } from '@/lib/supabase/admin'
import { resolveQuestions, typeQuestion } from './definition'
import { incidentPht } from './incident-time'
import { createLoader, type McdoLoader } from './load'
import { resolveMcdoType } from './mapping'
import { defaultStatus } from './status'
import { MCDO_COLOURS, type McdoColour, type McdoStatus } from './types'

export type ApprovePreview = {
  /** The UIR's post is a franchise store: the report is never sent to McDo (no type or status choice applies). */
  franchise: boolean
  /** The UIR's post is roving: its store is the report's pick, so "no store" means "not picked" rather than "not linked". */
  roving: boolean
  store: { code: string; name: string } | null
  /** The UIR's own colour (drives the colour hint); null when it has none. */
  colour: McdoColour | null
  /** Our type has no clear McDo match: the SA picks one (D10). */
  heldType: boolean
  aiSuggestedType: string | null
  /** The rule's status at approval time (no repeat-chain context here: the sender recomputes at payload build). */
  defaultStatus: McdoStatus
  typeChoices: { colour: McdoColour; choices: string[] }[]
}

export type PreviewDeps = {
  loader?: McdoLoader
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  client?: any
  todayPht?: string
}

export async function loadApprovePreview(uirId: string, deps: PreviewDeps = {}): Promise<ApprovePreview | null> {
  const client = deps.client ?? createAdminClient()
  const loader = deps.loader ?? createLoader(client)

  const [settings, facts] = await Promise.all([loader.settings(), loader.uirFacts([uirId])])
  const f = facts.get(uirId)
  if (!settings?.mcdoClientId || !f || f.clientId !== settings.mcdoClientId) return null

  const [mappings, definition, send] = await Promise.all([
    loader.mappings(),
    loader.definition(),
    client.from('uir_mcdo_sends').select('ai_suggested_type').eq('uir_id', uirId).maybeSingle() as Promise<{
      data: { ai_suggested_type: string | null } | null
    }>,
  ])

  const resolved = definition ? resolveQuestions(definition.definition) : null
  const q = resolved && resolved.ok ? resolved.q : null

  let heldType: boolean
  let ongoing = false
  let caseClosed = false
  if (q) {
    const r = resolveMcdoType({ ourColour: f.riskCategory, ourType: f.incidentType, overrideMcdoType: null }, mappings, q)
    heldType = !r.ok && r.hold === 'held_type'
    ongoing = r.ok ? r.ongoing : false
    caseClosed = r.ok ? r.caseClosed : false
  } else {
    // No stored form definition yet: judge by the mapping alone.
    const ourType = f.incidentType?.trim() ?? ''
    const row = f.riskCategory && ourType ? mappings.find((m) => m.ourColour === f.riskCategory && m.ourType === ourType) : undefined
    heldType = !!f.riskCategory && !!ourType && (!row || !row.active || !row.mcdoType)
    ongoing = row?.ongoing ?? false
    caseClosed = row?.caseClosed ?? false
  }

  const incident = incidentPht(f.incidentDateIso, f.whenText, f.filedAtIso)
  const todayPht = deps.todayPht ?? getRequestTodayPHT()
  return {
    franchise: f.franchise,
    roving: f.roving !== null,
    store: f.store ? { code: f.store.storeCode ?? '', name: f.store.storeName ?? '' } : null,
    colour: f.riskCategory,
    heldType,
    aiSuggestedType: heldType ? (send.data?.ai_suggested_type ?? null) : null,
    defaultStatus: defaultStatus({ incidentDay: incident.day || todayPht, todayPht, ongoing, caseClosed, isUpdate: false, chainOpenUntil: null }),
    typeChoices: q ? MCDO_COLOURS.map((colour) => ({ colour, choices: typeQuestion(q, colour).choices })) : [],
  }
}
