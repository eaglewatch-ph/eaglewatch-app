import { redirect } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { getAuthUser } from '@/lib/auth'
import { aliasMatchOr } from '@/lib/auth-link'
import { SOUNDOFF_EMPLOYEE_TYPES, pickSoundoffEmployee } from '@/lib/soundoff/employee-types'
import NewGuardSoundoffForm from './NewGuardSoundoffForm'
import { submitGuardSoundoff } from '../actions'
import {
  pickSoundoffDefaultDetachment,
  pickUsualDetachment,
  sortDetachmentsByRelevance,
  recentPickableIds,
} from '@/lib/soundoff/default-detachment'
import { getPrescribedHoursMatrix, getStorePrescribedHours } from '@/lib/soundoff/prescribed-matrix-cache'
import { suggestStartFor } from '@/lib/soundoff/suggest-start'
import { phtDateOf, formatTimestampDatePHT, formatPhtTimeIso } from '@/lib/datetime/pht'
import { getRequestNow, getRequestTodayPHT } from '@/lib/datetime/request-now'
import ShellOwnerGate from '@/components/offline/ShellOwnerGate'

export const metadata = { title: 'New Sound-off' }


// One column list for the active stores and for the closed store of an open Start.
const DETACHMENT_COLUMNS = 'id, name, city, area, status, latitude, longitude, duty_ds_start, duty_ds_end, duty_ns_start, duty_ns_end'

export default async function NewGuardSoundoffPage() {
  const supabase = await createClient()
  const user = await getAuthUser()
  if (!user) redirect('/login')

  // Phase 1 — guard lookup + the (large) detachments list run in parallel.
  // The detachments query doesn't depend on the guard record, so blocking on
  // it before kicking it off (the previous behavior) was wasted wall time on
  // mobile where each round-trip costs hundreds of ms.
  const [
    { data: guardRows },
    { data: detachmentRows },
  ] = await Promise.all([
    // Accept guard, sa or supervisor (SAs cover small detachments; supervisors stand post).
    // All matching rows are read; pickSoundoffEmployee picks like the submit action and offline identity: the login's own row, else a lone alias row (an ambiguous alias shows the not-linked state, as the action refuses it).
    supabase
      .from('employees')
      .select('id, detachment_id, store_id, shift, user_id, employee_type')
      .or(aliasMatchOr(user.id))
      .in('employee_type', [...SOUNDOFF_EMPLOYEE_TYPES])
      .order('employee_type', { ascending: true }),
    supabase
      .from('detachments')
      // The four duty_* columns feed the shift picker: they let it label each
      // radio with the store's real window, default to the sole shift a
      // single-post store runs, and warn on a shift the store doesn't post.
      // Four time columns over the active list is a negligible payload bump.
      // latitude/longitude feed the wrong-store GPS warning below — all 309
      // active detachments carry coordinates, so the check is near-universal.
      .select(DETACHMENT_COLUMNS)
      .neq('status', 'terminated')
      .order('name', { ascending: true }),
  ])
  const guard = pickSoundoffEmployee(guardRows, user.id)
  const detachments = (detachmentRows ?? []) as {
    id: string
    name: string
    city: string | null
    area: string | null
    status: string
    latitude: number | null
    longitude: number | null
    duty_ds_start: string | null
    duty_ds_end: string | null
    duty_ns_start: string | null
    duty_ns_end: string | null
  }[]

  // Phase 2 — the guard's open Start (for the baseline anchor date + the
  // auto-suggest) and their recent-detachment history both depend on the
  // guard record but are independent of each other; run them in parallel.
  const today = getRequestTodayPHT()
  const nowMs = getRequestNow()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const supaAny = supabase as any
  const [openStartRes, recentDetRes] = await Promise.all([
    // The open Start an End would close, whichever of the guard's logins filed it
    // (#3240): my_open_start is the same database rule the action reads, so a
    // linked login sees the other login's open Start (a plain read under RLS
    // shows only the rows this login filed). Its PHT date is the work_date the
    // DTR cell uses (soundoff_work_date), so it is also the date whose IDOF
    // governs the threshold we show. Unbounded: an End can close a Start filed
    // days ago. Also the sole source for the "Auto-suggested: X hrs" anchor
    // below (suggestStartFor) — a calendar-day bound (naive OR PHT-midnight)
    // finds the wrong Start on a majority of night shifts that cross midnight;
    // see suggest-start.ts. A failed read gives data null: no open session,
    // today is the anchor (the action re-judges the End itself).
    guard?.id
      ? supaAny.rpc('my_open_start', { p_guard: guard.id })
      : Promise.resolve({ data: null }),
    // Where the guard recently filed — used to (a) default the detachment
    // picker to their most-recent post and (b) derive their "usual" post to
    // nudge on a mismatch. Runs in parallel here so it adds no wall-time. 60
    // rows ≈ a month of duty, enough for a stable most-frequent signal.
    guard?.id
      ? supaAny
          .from('guard_soundoffs')
          .select('detachment_id, submitted_at')
          .eq('guard_id', guard.id)
          .not('detachment_id', 'is', null)
          .is('deleted_at', null)
          .order('submitted_at', { ascending: false })
          .limit(60)
      : Promise.resolve({ data: null }),
  ])
  // Only an End ever produces an extension / undertime row, and an End anchors
  // to its open Start's PHT date. With no open Start there is no open session,
  // so today is the right date for the next one.
  // A failed my_open_start read fails CLOSED, like the action's own read: a guessed "no open Start" would anchor an overnight End to today's prescribed hours and hide the extension report. The page still renders (a throw here streams as an HTTP 200 the service worker would cache as the offline shell): the form gets openStartUnreadable and files no End online.
  const openStartUnreadable = Boolean(openStartRes.error)
  const openStartRow = ((openStartRes.data as { id: string; submitted_at: string; detachment_id: string | null }[] | null) ?? [])[0] ?? null
  const latestWorked = openStartRow ? { submitted_at: openStartRow.submitted_at, type: 'start' } : null
  const anchorDate =
    latestWorked ? phtDateOf(latestWorked.submitted_at) : today

  // The same open-Start lookup feeds the form's "Auto-suggested: X hrs" note.
  // See suggest-start.ts for why this replaces a calendar-day (today /
  // PHT-today) bound.
  const startSuggestion = suggestStartFor(latestWorked, nowMs)
  const openStartTime = startSuggestion.kind === 'open' ? startSuggestion.startAt : null
  const staleStartLabel =
    startSuggestion.kind === 'stale'
      ? `${formatTimestampDatePHT(startSuggestion.startAt, { month: 'short' })} ${formatPhtTimeIso(startSuggestion.startAt)}`
      : null

  // Per-date server cache — the matrix is identical for every active user, so
  // repeat page loads within the TTL skip the RPC entirely.
  const matrixRows = await getPrescribedHoursMatrix(supaAny, anchorDate)
  const prescribedByDet = new Map<string, { DS: number | null; NS: number | null }>()
  for (const r of matrixRows) {
    const cur = prescribedByDet.get(r.detachment_id) ?? { DS: null, NS: null }
    if (r.shift === 'DS') cur.DS = Number(r.hours)
    else if (r.shift === 'NS') cur.NS = Number(r.hours)
    prescribedByDet.set(r.detachment_id, cur)
  }
  const detachmentsWithBaseline = detachments.map((d) => ({
    ...d,
    prescribed_ds: prescribedByDet.get(d.id)?.DS ?? null,
    prescribed_ns: prescribedByDet.get(d.id)?.NS ?? null,
  }))
  // Default the picker to where the guard MOST RECENTLY filed (falling back to
  // their home assignment). Guards routinely cover a store other than their
  // home for weeks without the record being updated; defaulting to the stale
  // home made sound-offs land at the wrong store, invisible to the monitor of
  // where they actually work. The picker only lists active detachments, so a
  // terminated home/last-post is never pre-selected. The server action blocks a
  // terminated target authoritatively regardless.
  const homeDetId = guard?.detachment_id ?? null
  const homeIsActive = homeDetId ? detachments.some((d) => d.id === homeDetId) : true
  const recentDetachmentIds = ((recentDetRes.data ?? []) as { detachment_id: string }[])
    .map((r) => r.detachment_id)
  const activeDetachmentIds = detachments.map((d) => d.id)
  const defaultDetachmentId = pickSoundoffDefaultDetachment({
    recentDetachmentIds,
    activeDetachmentIds,
    homeDetachmentId: homeDetId,
  })
  // "Usual" post = most-frequent recent active detachment. Passed to the form so
  // it can softly nudge the guard if they pick a store they don't normally file
  // at (catches the wrong-store misfile before it happens). The form decides
  // when to show it (only on a real mismatch, not the pre-filled default).
  const usualDetachmentId = pickUsualDetachment(recentDetachmentIds, activeDetachmentIds)
  const usualDetachmentName = usualDetachmentId
    ? detachments.find((d) => d.id === usualDetachmentId)?.name ?? null
    : null
  // Order the picker by RELEVANCE, not alphabetically. Alphabetical order made
  // the first row a trap: "Abercrombie & Fitch - Mall of Asia" sorts ahead of
  // every other active detachment, so a mis-tap filed there — and since the
  // default is the most-recently-used store, that one slip became the
  // pre-selected default for every sound-off after it. A&F collected rows from
  // 15 guards this way; only 3 were actually posted there.
  const recentIds = recentPickableIds(recentDetachmentIds, activeDetachmentIds)
  const orderedDetachments = sortDetachmentsByRelevance(detachmentsWithBaseline, {
    recentDetachmentIds,
    homeDetachmentId: homeDetId,
  })

  // The open Start's store may have closed since the guard started there, so it is missing from the list above. The guard can still
  // End that duty there (the action allows exactly this), so hand it to the form on its own. A failed read leaves it out and the form asks for a reload on End.
  const openStoreId = openStartRow?.detachment_id ?? null
  let closedOpenStore: ((typeof detachmentsWithBaseline)[number] & { isHome: boolean }) | null = null
  let openStoreUnreadable = false
  if (openStoreId && !activeDetachmentIds.includes(openStoreId)) {
    const { data: openStore, error: openStoreError } = await supabase
      .from('detachments')
      .select(DETACHMENT_COLUMNS)
      .eq('id', openStoreId)
      .maybeSingle<(typeof detachments)[number]>()
    if (openStoreError) {
      console.error('[guard-soundoff] open Start store read failed', openStoreError)
      openStoreUnreadable = true
    }
    if (openStore?.status === 'terminated') {
      const hours = await getStorePrescribedHours(supaAny, openStoreId, anchorDate)
      closedOpenStore = { ...openStore, ...hours, isHome: openStoreId === homeDetId }
    }
  }

  let terminatedHomeName: string | null = null
  if (homeDetId && !homeIsActive) {
    const { data: homeDet } = await supabase
      .from('detachments')
      .select('name, status')
      .eq('id', homeDetId)
      .maybeSingle<{ name: string | null; status: string }>()
    if (homeDet?.status === 'terminated') {
      terminatedHomeName = homeDet.name ?? 'your assigned detachment'
    }
  }

  return (
    <ShellOwnerGate userId={user.id}>
      <div className="p-6 max-w-md">
        <h1 className="text-xl font-bold text-gray-900 mb-1">Guard Sound-off</h1>
        <p className="text-sm text-gray-500 mb-6">Record your start, end of duty, or day-off.</p>
        <NewGuardSoundoffForm
          action={submitGuardSoundoff}
          openStartTime={openStartTime}
          openStartId={openStartRow?.id ?? null}
          openStartUnreadable={openStartUnreadable}
          staleStartLabel={staleStartLabel}
          detachments={orderedDetachments}
          recentDetachmentIds={recentIds}
          defaultDetachmentId={defaultDetachmentId}
          usualDetachmentId={usualDetachmentId}
          usualDetachmentName={usualDetachmentName}
          terminatedHomeName={terminatedHomeName}
          closedOpenStore={closedOpenStore}
          openStoreUnreadable={openStoreUnreadable}
          userId={user.id}
          nowMs={nowMs}
        />
      </div>
    </ShellOwnerGate>
  )
}
