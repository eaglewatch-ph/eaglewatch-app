// Server Component panel for the "Duty Pattern" view of a guard's profile.
// Used by:
//   - app/dashboard/employees/[id]/consecutive-duty/page.tsx (standalone
//     route, for SAs / supervisors and direct ?around= links from soundoff /
//     deviation rows)
//   - app/dashboard/admin/human-resources/employees/[id]/page.tsx
//     (in-place tab, no route swap)
//
// The standalone route wraps this with its own breadcrumb + header card;
// the admin profile mounts it under the existing employee header. Both get
// the same focus-window table and color-legend body.
//
// ROW SCOPE: dtr_entries / guard_soundoffs are row-scoped by RLS (below the admin tier a viewer reads only the rows
// filed at their own sites), so the day rows come from the SESSION client and list only in-scope days. Two server-only
// all-site calculations read through the admin client and only their RESULT reaches the page (owner decision 2026-11-14):
// the streak RPC (counts include days worked at other sites; it only tints / labels rendered rows) and the leave-window
// closure (a leave closes at the guard's first duty day, which may be at another site; the client component receives
// per-rendered-row "Leave-covered" labels, never the duty dates). A third all-site read, of the leave movements, only
// stops an unfiled day off from being listed on a leave the viewer cannot read.

import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import DeviationLoadBanner from '@/components/deviations/DeviationLoadBanner'
import { createLoadErrorTracker } from '@/lib/deviations/load-error'
import { unfiledDaysOff } from '@/lib/duty-history/per-day'
import { REST_CREDITING_LEAVE_TYPES, isDateOnLeave, type LeaveMovement } from '@/lib/movements/leave-window'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import DutyPatternClient, { type DutyPatternRow } from './DutyPatternClient'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { addDaysPHT } from '@/lib/datetime/pht'

// Days of context shown on either side of the focus date.
const CONTEXT_DAYS = 14
// An unfiled day off is at most six days long, so the duties bounding one in the window are at most this far outside it.
const EDGE_DAYS = 7

export default async function DutyPatternPanel({
  guardId,
  focusDate,
  isAdmin = false,
}: {
  guardId: string
  focusDate: string  // YYYY-MM-DD
  isAdmin?: boolean  // gates the per-row detachment hyperlink (admin-only route)
}) {
  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const supa = supabase as any
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const adminClient = createAdminClient() as any

  const startStr = addDaysPHT(focusDate, -CONTEXT_DAYS)
  const endStr   = addDaysPHT(focusDate, CONTEXT_DAYS)

  const track = createLoadErrorTracker('duty-pattern')

  const [dtrRes, streakRes, leaveRes, dutyDatesRes, detsRes, startSoundoffRes, allLeaveRes] = await Promise.all([
    supa
      .from('dtr_entries')
      .select('work_date, status, shift, time_in, time_out, hours_rendered, detachment_id, flag_type, is_extension, is_undertime')
      .eq('guard_id', guardId)
      .gte('work_date', addDaysPHT(startStr, -EDGE_DAYS))
      .lte('work_date', addDaysPHT(endStr, EDGE_DAYS))
      .order('work_date', { ascending: false }),
    // 🚨 SERVICE KEY, for this read, the duty-dates read and the last read (all-site leave) ONLY — every other query here stays on the session
    // client so RLS still applies. The RPC reads a matview REVOKE'd from authenticated. For an authenticated
    // non-admin caller it is now row-scoped in SQL (streak-RPC row-scope migration), but the streak COUNTS must still
    // include days worked at other sites (owner "totals only"), which only the service path returns. The gate is
    // the page — consecutive-duty/page.tsx admits the admin tier, or a staff viewer for whom canViewDutyPattern
    // holds (guard in scope or an RLS-visible row). Its output is used ONLY to tint / label the rendered
    // (in-scope) rows below, keyed by their work_date — an other-site day is never rendered.
    adminClient
      .rpc('get_consecutive_streaks', {
        p_guard_id: guardId,
        p_start: startStr,
        p_end: endStr,
      }),
    supa
      .from('guard_movement_reports')
      .select('movement_type, effective_date, expected_return, review_status')
      .eq('guard_id', guardId)
      .in('movement_type', REST_CREDITING_LEAVE_TYPES as unknown as string[])
      .eq('review_status', 'acknowledged'),
    // Every duty day this guard has ever filed (at ANY site: admin client, see the header), unbounded by the ±CONTEXT_DAYS
    // window: a leave window closes at the guard's FIRST duty day on or after
    // effective_date, and that day is routinely outside the visible range (the
    // leave started months ago). One guard, 120 rows at the prod maximum today —
    // but a guard filing daily crosses PostgREST's silent 1,000-row ceiling in
    // about three years, and truncation drops the NEWEST dates, which is exactly
    // the half this rule reads. fetchAllRows, therefore, not a bare select; it
    // throws, so adapt it to the { data, error } shape the tracker expects.
    // Every status, not only `present`: a date with any row at any site is not an unfiled day off. Only dates leave this read.
    fetchAllRows<{ work_date: string; status: string | null }>(
      () =>
        adminClient
          .from('dtr_entries')
          .select('work_date, status')
          .eq('guard_id', guardId)
          .order('work_date', { ascending: true }),
    ).then(
      (data) => ({ data, error: null }),
      (error: unknown) => ({ data: null, error }),
    ),
    supa
      .from('detachments')
      .select('id, name'),
    supa
      .from('guard_soundoffs')
      .select('id, submitted_at')
      .eq('guard_id', guardId)
      .eq('type', 'start')
      .is('deleted_at', null)
      .gte('submitted_at', `${startStr}T00:00:00+08:00`)
      .lte('submitted_at', `${endStr}T23:59:59+08:00`),
    // Every acknowledged leave, whoever filed it (admin client): RLS hides another user's movements without an error.
    // Used ONLY to leave a day out of the unfiled days off; rows are labelled from the session read above.
    adminClient
      .from('guard_movement_reports')
      .select('movement_type, effective_date, expected_return, review_status')
      .eq('guard_id', guardId)
      .in('movement_type', REST_CREDITING_LEAVE_TYPES as unknown as string[])
      .eq('review_status', 'acknowledged'),
  ])

  // The DTR rows ARE the table: no rows and no error is a genuinely blank
  // window, no rows WITH an error is a blank window we invented.
  track.note('duty records', dtrRes.error, { fatal: true })
  // The streak RPC only tints rows and drives the legend. Losing it used to be
  // invisible — every row rendered plain white, exactly as an un-fatiguing
  // guard would — which is the same silent-zero bug as the SA dashboard's.
  track.note('consecutive-duty streaks', streakRes.error)
  // Leave coverage suppresses false streak breaks; without it a leave-covered
  // day reads as a plain absence, so say so rather than mislabel the day.
  track.note('leave movements', leaveRes.error)
  // Without this the leave window cannot be closed (and, with the session client, a guard's other-site duty days
  // would be invisible to it), so a guard back on duty would be tagged Leave-covered forever — the exact bug 20260907160000 fixed
  // in the matview. Losing it must not read as "no leave".
  track.note('duty dates', dutyDatesRes.error)
  track.note('detachment names', detsRes.error)
  track.note('start sound-offs', startSoundoffRes.error)
  track.note('leave records for days off', allLeaveRes.error)
  const loadError = track.failure()

  const dtrRows = dtrRes.data
  const streakRows = streakRes.data
  const leaveRows = leaveRes.data
  const dets = detsRes.data
  const startSoundoffs = startSoundoffRes.data

  const startSoundoffIdByDate = new Map<string, string>()
  for (const s of (startSoundoffs ?? []) as Array<{ id: string; submitted_at: string }>) {
    const phtDate = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Manila', year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(new Date(s.submitted_at))
    if (!startSoundoffIdByDate.has(phtDate)) startSoundoffIdByDate.set(phtDate, s.id)
  }

  const streakByDate = new Map<string, { duty: number | null; off: number | null }>()
  for (const r of (streakRows ?? []) as Array<{ work_date: string; duty_streak_days: number | null; off_streak_days: number | null }>) {
    streakByDate.set(r.work_date, { duty: r.duty_streak_days, off: r.off_streak_days })
  }
  const detNameById = new Map<string, string>()
  for (const d of (dets ?? []) as Array<{ id: string; name: string }>) detNameById.set(d.id, d.name)

  // The window rule itself lives in lib/movements/leave-window.ts — the TS
  // mirror of v_dtr_consecutive_streaks / duty_streak_is_bounded() (migration
  // 20260907160000), unit-tested there. The old form inlined here
  // (`expected_return === null || date < expected_return`) tagged every later
  // day of an open-ended leave as Leave-covered, so a guard who simply resumed
  // filing — 4 of 6 such guards have no return-to-duty movement at all — stayed
  // purple indefinitely while the streak column beside it counted the same days
  // as duty. The caption below promises those two agree; this is what keeps it
  // honest.
  const allDays = (dutyDatesRes.data ?? []) as Array<{ work_date: string; status: string | null }>
  const dutyDates = allDays
    .filter((d) => d.status === 'present')
    .map((d) => d.work_date)
    .sort()
  const leaveMovements = (leaveRows ?? []) as LeaveMovement[]

  function isOnLeave(date: string): boolean {
    return isDateOnLeave(date, leaveMovements, dutyDates)
  }

  type Row = {
    work_date: string
    status: string
    shift: string | null
    time_in: string | null
    time_out: string | null
    hours_rendered: number | null
    detachment_id: string | null
    flag_type: string | null
    is_extension: boolean | null
    is_undertime: boolean | null
  }
  // The read reaches past the window to judge the days off at its edges; only the window is rendered.
  const readRows = (dtrRows ?? []) as Row[]
  const rows = readRows.filter((r) => r.work_date >= startStr && r.work_date <= endStr)
  const PHT = new Intl.DateTimeFormat('en-PH', { timeZone: 'Asia/Manila', hour: '2-digit', minute: '2-digit', hour12: false })

  const view: DutyPatternRow[] = rows.map((r) => {
    const streak = streakByDate.get(r.work_date)
    const onLeave = isOnLeave(r.work_date)
    const isFocus = r.work_date === focusDate
    const statusLabel = onLeave ? 'Leave-covered' : r.status
    const statusCls =
        onLeave                    ? 'bg-purple-100 text-purple-700 border-purple-300'
      : r.status === 'present'     ? 'bg-emerald-100 text-emerald-700 border-emerald-300'
      : r.status === 'day_off'     ? 'bg-sky-100 text-sky-700 border-sky-300'
      : 'bg-gray-100 text-gray-700 border-gray-300'
    const duty = streak?.duty ?? null
    const off  = streak?.off  ?? null
    const streakBg =
        duty != null && duty >= 7 ? 'bg-purple-100  hover:bg-purple-200'
      : duty === 6                ? 'bg-red-100     hover:bg-red-200'
      : duty === 5                ? 'bg-amber-100   hover:bg-amber-200'
      : off  != null && off  >= 3 ? 'bg-emerald-200 hover:bg-emerald-300'
      : off  === 2                ? 'bg-emerald-100 hover:bg-emerald-200'
      : off  === 1                ? 'bg-emerald-50  hover:bg-emerald-100'
      : 'hover:bg-gray-50'
    const rowCls = isFocus ? `${streakBg} border-l-4 border-l-amber-500` : streakBg
    const hoursWindow = (r.time_in || r.time_out)
      ? `${r.time_in  ? PHT.format(new Date(r.time_in))  : '—'} – ${r.time_out ? PHT.format(new Date(r.time_out)) : '—'}`
      : null
    return {
      workDate: r.work_date,
      statusLabel,
      statusCls,
      rowCls,
      isFocus,
      dutyStreak: duty,
      offStreak:  off,
      shift: r.shift,
      hoursRendered: r.hours_rendered != null ? Number(r.hours_rendered) : null,
      hoursWindow,
      detachmentName: r.detachment_id ? (detNameById.get(r.detachment_id) ?? '') : '',
      detachmentId: r.detachment_id ?? null,
      startSoundoffId: startSoundoffIdByDate.get(r.work_date) ?? null,
    }
  })

  // Days off nobody filed, inside the window. A failed all-site leave read would turn leave days into them, so it adds
  // none (a failed duty-dates read leaves no dates, so none either).
  // Below the admin tier, only breaks between two duties the viewer can read themselves: any other break would tell
  // them when the guard was on duty (or filed something) at another site.
  if (!allLeaveRes.error) {
    const allLeave = (allLeaveRes.data ?? []) as LeaveMovement[]
    const ownDates = new Set(readRows.map((r) => r.work_date))
    const mayUse = (date: string) => isAdmin || ownDates.has(date)
    // A row filed between the two DTR reads is only in the viewer's own: it is not a blank day either.
    const rowDates = new Set([...allDays.map((d) => d.work_date), ...ownDates])
    for (const date of unfiledDaysOff(dutyDates, rowDates, (d) => isDateOnLeave(d, allLeave, dutyDates), mayUse)) {
      if (date < startStr || date > endStr) continue
      view.push({
        workDate: date,
        statusLabel: 'No duty (day off, not filed)',
        statusCls: 'bg-sky-50 text-sky-700 border-sky-300 border-dashed',
        rowCls: date === focusDate ? 'hover:bg-muted border-l-4 border-l-amber-500' : 'hover:bg-muted',
        isFocus: date === focusDate,
        dutyStreak: null,
        offStreak: null,
        shift: null,
        hoursRendered: null,
        hoursWindow: null,
        detachmentName: '',
        detachmentId: null,
        startSoundoffId: null,
      })
    }
    view.sort((a, b) => b.workDate.localeCompare(a.workDate))
  }

  const streaksFailed = loadError?.sources.includes('consecutive-duty streaks') ?? false

  return (
    <div className="space-y-4">
      {loadError && <DeviationLoadBanner failure={loadError} />}

      <div className="text-xs text-gray-500 text-right">
        Window: {startStr} → {endStr} · Focus: <span className="font-semibold text-gray-900">{focusDate}</span>
      </div>

      <DutyPatternClient rows={view} isAdmin={isAdmin} />

      <div className="bg-white border border-gray-200 rounded-xl p-4 text-xs text-gray-600 space-y-2">
        <div className="font-semibold text-gray-800">Row colors</div>
        {streaksFailed && (
          <p className="text-amber-800 bg-amber-50 border border-amber-200 rounded p-2">
            Streak counts didn&apos;t load, so no row is tinted below and the Duty / Day-off
            columns are blank. An untinted row here does <span className="font-semibold">not</span> mean
            the guard is inside the 6-day limit.
          </p>
        )}
        <div className="flex flex-wrap gap-3 items-center">
          <span className="inline-flex items-center gap-1.5">
            <span className="inline-block w-4 h-4 rounded bg-amber-100  border border-amber-300" />
            5th duty day
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="inline-block w-4 h-4 rounded bg-red-100    border border-red-300" />
            6th duty day
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="inline-block w-4 h-4 rounded bg-purple-100 border border-purple-300" />
            7th+ duty day (violation)
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="inline-block w-4 h-4 rounded bg-emerald-50  border border-emerald-200" />
            day-off
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="inline-block w-4 h-4 rounded bg-emerald-100 border border-emerald-300" />
            2nd day-off
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="inline-block w-4 h-4 rounded bg-emerald-200 border border-emerald-400" />
            3+ day-off
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="inline-block w-4 h-4 rounded bg-sky-50 border border-dashed border-sky-300" />
            No duty (day off, not filed)
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="inline-block w-1 h-4 rounded-sm bg-amber-500" />
            Focus day (left border)
          </span>
        </div>
        <p className="pt-1">
          Streak counts come from <code className="text-gray-700">v_dtr_consecutive_streaks</code>. Days
          covered by an acknowledged leave are tagged{' '}
          <span className="text-purple-700">Leave-covered</span> and do not break or extend either streak.
          A leave runs until its expected return <em>or</em> the guard&rsquo;s first filed duty day,
          whichever comes first — so filing a duty day ends the leave here even when no
          return-to-duty movement was ever recorded.
        </p>
        <p>
          Streak counts include days worked at other sites, which are not listed here.
        </p>
      </div>
    </div>
  )
}

// Default focus date is today in PHT (used when `?around=` is absent).
export function defaultDutyPatternFocusDate(around: string | undefined): string {
  if (around && /^\d{4}-\d{2}-\d{2}$/.test(around)) return around
  return getRequestTodayPHT()
}
