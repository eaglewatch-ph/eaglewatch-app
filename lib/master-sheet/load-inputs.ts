import 'server-only'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import type { IdofEntry } from '@/types/master-lists'
import type { DetachmentCheckRow } from './diff'
import { loadAllLinks } from './links'
import { makeOptionCanon } from './import-plan'
import { withPoolSubs } from './headcount'
import { loadClientRequirements } from '@/lib/client-requirements/load'

/* eslint-disable @typescript-eslint/no-explicit-any */
type Client = any

const DOW = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const
// Only what the headcount math reads from an IDOF row (the permanent coverage test, the validity window and the 14 per-day counts).
const IDOF_COLS = ['id', 'detachment_id', 'post_type', 'request_type', 'start_date', 'end_date', ...DOW.flatMap((d) => [`${d}_ds_count`, `${d}_ns_count`])].join(', ')
const DET_COLS = 'id, name, status, client_id, batch_id, reliever_ratio, min_years_experience, height_req, lady_guard_required, lg_height_req, education_req, uniform_type, ppe_exposed, ojt_allowance, additional_req, final_interview_by, ojt_days, duty_ds_start, duty_ns_end, supervisor_day_off, ds_count, ns_count, start_date, parent_detachment_id, end_date'

/** The uniform option list (labels + old spellings): the database stores a sheet value as its canonical label, so a comparison uses that. */
export async function loadUniformCanon(sb: Client) {
  const values = await fetchAllRows<{ id: string; label: string }>(() => sb.from('option_list_values').select('id, label').eq('list_key', 'uniform_type'))
  const aliases = await fetchAllRows<{ option_id: string; alias_norm: string }>(() => sb.from('option_list_aliases').select('option_id, alias_norm').eq('list_key', 'uniform_type'), 1000, { tiebreak: 'alias_norm' })
  return makeOptionCanon(values, aliases)
}

/** The IDOF rows of the given detachments, grouped (chunked: never a long `.in()`; each read throws on an error). */
export async function loadIdofsByDetachment(sb: Client, detachmentIds: string[]): Promise<Map<string, IdofEntry[]>> {
  const idofRows = await selectAllInChunks<IdofEntry & { detachment_id: string }>(detachmentIds, (chunk) => sb.from('idof_entries').select(IDOF_COLS).in('detachment_id', chunk))
  const byDetachment = new Map<string, IdofEntry[]>()
  for (const r of idofRows) byDetachment.set(r.detachment_id, [...(byDetachment.get(r.detachment_id) ?? []), r])
  return byDetachment
}

/**
 * Everything the check compares the sheet with, read in full (paged / chunked, each read throws on an error: a short read must abort the
 * publication, never publish a partial picture).
 */
export async function loadCheckInputs(sb: Client, todayPht: string) {
  const links = await loadAllLinks(sb)
  const dets = await fetchAllRows<DetachmentCheckRow>(() => sb.from('detachments').select(DET_COLS))
  const batches = await fetchAllRows<{ id: string; batch_number: number; active: boolean }>(() => sb.from('payroll_batches').select('id, batch_number, active'))
  const linked = [...new Set(links.flatMap((l) => (l.detachment_id ? [l.detachment_id] : [])))]
  // A linked site's pooled subs (live, linked to no sheet row) count with it, so their IDOF rows are read too.
  const idofsByDetachment = await loadIdofsByDetachment(sb, withPoolSubs(linked, { all: dets, linkedIds: new Set(linked) }, todayPht))
  return { links, dets, batches, idofsByDetachment, uniformCanon: await loadUniformCanon(sb), clientReqs: await loadClientRequirements(sb) }
}
