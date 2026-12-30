'use client'

import { photoHref } from '@/lib/storage/media-href'
import Link from 'next/link'
import TamperRiskBadge from '@/components/TamperRiskBadge'
import LostPhotoNote, { type PhotoLostReason } from '@/components/reports/LostPhotoNote'
import { computeTamperRisk } from '@/lib/tamper-risk'
import SessionActions from './SessionActions'
import { SessionSelectCheckbox } from './GuardSoundoffBulk'
import type { SessionControls } from '@/lib/soundoff/session-controls'
import type { Session } from '@/lib/soundoff/pair'
import { TAP_MD } from '@/lib/ui/tap-target'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'

const SHIFT_BADGE: Record<string, string> = {
  DS: 'bg-amber-100 text-amber-800 border border-amber-200',
  NS: 'bg-indigo-100 text-indigo-800 border border-indigo-200',
}

// One <tr> in the Sound-off History table. Renders three flavors:
//   - Day-off:  single chip + date in the Start cell, dashes elsewhere
//   - Open:     Start filled, End columns show a "Pending" pill + amber Risk
//   - Paired:   Start + End cells both populated
//   - Orphan:   Start columns show "Missing" pill, End filled

export default function SessionRow({
  session,
  index,
  isTrueAdmin,
  canSeeAll,
  controls,
}: {
  session: Session
  index: number
  /** The admin tier: only the link to the guard's HR record (edit / void rights are per leg, in `controls`). */
  isTrueAdmin: boolean
  canSeeAll: boolean
  /** Per-leg Edit / Delete controls + the bulk checkbox rule (lib/soundoff/session-controls), computed by the page. */
  controls: SessionControls
}) {
  const { kind, owner, detachment, sa_name, shift, hours_rendered, start, end, day_off, is_open, is_orphan_end } = session

  const guardCell = canSeeAll ? (
    <td className="px-4 py-3 font-medium text-gray-900 whitespace-nowrap">
      {isTrueAdmin ? (
        // tap-ok: inside the `hidden md:block` desktop table — never reaches a thumb
        <Link
          href={`/dashboard/admin/human-resources/employees/${owner.id}`}
          className="text-blue-700 hover:text-blue-900 hover:underline"
        >
          {owner.full_name}
        </Link>
      ) : (
        owner.full_name
      )}
      {owner.guard_code && (
        <div className="text-[10px] text-gray-400 font-mono">{owner.guard_code}</div>
      )}
    </td>
  ) : null

  // The bulk checkbox shows only when EVERY leg is the viewer's to trash (admin / own report); Edit / Delete are per leg.
  const canEdit = controls.bulkSelectable

  if (kind === 'day_off') {
    return (
      <tr className="hover:bg-gray-50 transition-colors">
        <td className="px-3 py-3 text-xs text-gray-400 tabular-nums whitespace-nowrap">
          <SessionSelectCheckbox sessionKey={session.key} canEdit={canEdit} />{index + 1}
        </td>
        {guardCell}
        <td className="px-4 py-3 text-gray-500">
          <div className="whitespace-nowrap">{detachment?.name ?? '—'}</div>
          {detachment?.city && <div className="text-xs text-gray-400">{detachment.city}</div>}
        </td>
        <td className="px-4 py-3 text-gray-500">{sa_name ?? '—'}</td>
        <td className="px-4 py-3 text-center">—</td>
        <td className="px-4 py-3 text-center">—</td>
        {/* Start subgroup — use as the "Day-off" indicator */}
        <td className="px-4 py-3 text-gray-700 whitespace-nowrap" colSpan={4}>
          <span className="inline-flex px-2.5 py-1 rounded-full text-xs font-medium bg-blue-100 text-blue-800 border border-blue-200">
            Day-off
          </span>
          <span className="ml-2 text-gray-700"><PhtDateTime value={day_off!.submitted_at} preset="medium" fallback={''} /></span>
          {day_off!.updated_at && day_off!.updated_at !== day_off!.submitted_at && (
            <div className="text-[10px] text-gray-400 italic">edited <PhtDateTime value={day_off!.updated_at} preset="medium" fallback={''} /></div>
          )}
        </td>
        {/* End subgroup is collapsed because of the colSpan above */}
        <td className="px-4 py-3 text-right whitespace-nowrap">
          <SessionActions controls={controls} variant="table" />
        </td>
      </tr>
    )
  }

  function startCells() {
    if (start) {
      const risk = computeTamperRisk({
        latitude: start.latitude, longitude: start.longitude,
        photoUrl: start.photo_url, isOnDuty: true,
      })
      const photoLink = photoHref(start.photo_url)
      return (
        <>
          <td className="px-4 py-3 text-gray-700 whitespace-nowrap">
            <PhtDateTime value={start.submitted_at} preset="medium" fallback={''} />
            {start.updated_at && start.updated_at !== start.submitted_at && (
              <div className="text-[10px] text-gray-400 italic">edited <PhtDateTime value={start.updated_at} preset="medium" fallback={''} /></div>
            )}
          </td>
          <td className="px-4 py-3">
            {start.photo_url && start.photo_lost_at ? (
              <LostPhotoNote className="py-2 px-3" reason={start.photo_lost_reason as PhotoLostReason} />
            ) : photoLink ? (
              <a href={photoLink} target="_blank" rel="noreferrer"
                className="py-2 px-3 inline-block min-h-11 text-sm text-blue-600 hover:underline">View</a>
            ) : '—'}
          </td>
          <td className="px-4 py-3 text-gray-400 text-xs whitespace-nowrap">
            {start.latitude != null
              ? `${start.latitude.toFixed(4)}, ${start.longitude!.toFixed(4)}`
              : '—'}
          </td>
          <td className="px-4 py-3">
            <TamperRiskBadge risk={risk} verifiedFallback={true} />
          </td>
        </>
      )
    }
    // Orphan-end branch: no Start filed.
    return (
      <>
        <td className="px-4 py-3 text-gray-400 italic" colSpan={4}>
          <span className="inline-flex px-2.5 py-1 rounded-full text-xs font-medium bg-red-100 text-red-800 border border-red-200">
            Missing Start
          </span>
        </td>
      </>
    )
  }

  function endCells() {
    if (end) {
      const risk = computeTamperRisk({
        latitude: end.latitude, longitude: end.longitude,
        photoUrl: end.photo_url, isOnDuty: true,
      })
      const photoLink = photoHref(end.photo_url)
      return (
        <>
          <td className="px-4 py-3 text-gray-700 whitespace-nowrap">
            <PhtDateTime value={end.submitted_at} preset="medium" fallback={''} />
            {end.updated_at && end.updated_at !== end.submitted_at && (
              <div className="text-[10px] text-gray-400 italic">edited <PhtDateTime value={end.updated_at} preset="medium" fallback={''} /></div>
            )}
          </td>
          <td className="px-4 py-3">
            {end.photo_url && end.photo_lost_at ? (
              <LostPhotoNote className="py-2 px-3" reason={end.photo_lost_reason as PhotoLostReason} />
            ) : photoLink ? (
              <a href={photoLink} target="_blank" rel="noreferrer"
                className="py-2 px-3 inline-block min-h-11 text-sm text-blue-600 hover:underline">View</a>
            ) : '—'}
          </td>
          <td className="px-4 py-3 text-gray-400 text-xs whitespace-nowrap">
            {end.latitude != null
              ? `${end.latitude.toFixed(4)}, ${end.longitude!.toFixed(4)}`
              : '—'}
          </td>
          <td className="px-4 py-3">
            <TamperRiskBadge risk={risk} verifiedFallback={true} />
          </td>
        </>
      )
    }
    // Pending branch: Start filed, no End yet.
    return (
      <>
        <td className="px-4 py-3 text-amber-700 italic" colSpan={4}>
          <span className="inline-flex px-2.5 py-1 rounded-full text-xs font-medium bg-amber-100 text-amber-800 border border-amber-200">
            Pending End ⚠
          </span>
        </td>
      </>
    )
  }

  const rowToneCls = is_open
    ? 'bg-amber-50/30 hover:bg-amber-50'
    : is_orphan_end
      ? 'bg-red-50/30 hover:bg-red-50'
      : 'hover:bg-gray-50'

  return (
    <tr className={`${rowToneCls} transition-colors`}>
      <td className="px-3 py-3 text-xs text-gray-400 tabular-nums align-top whitespace-nowrap">
        <SessionSelectCheckbox sessionKey={session.key} canEdit={canEdit} />{index + 1}
      </td>
      {guardCell}
      <td className="px-4 py-3 text-gray-500 align-top">
        <div className="whitespace-nowrap">{detachment?.name ?? '—'}</div>
        {detachment?.city && <div className="text-xs text-gray-400">{detachment.city}</div>}
      </td>
      <td className="px-4 py-3 text-gray-500 align-top">{sa_name ?? '—'}</td>
      <td className="px-4 py-3 text-center align-top">
        {shift ? (
          <span className={`inline-flex px-2.5 py-1 rounded-full text-xs font-medium ${SHIFT_BADGE[shift] ?? 'bg-gray-100 text-gray-600'}`}>
            {shift}
          </span>
        ) : '—'}
      </td>
      <td className="px-4 py-3 text-center font-mono text-gray-800 align-top">
        {hours_rendered != null ? `${hours_rendered}h` : '—'}
      </td>
      {startCells()}
      {endCells()}
      <td className="px-4 py-3 text-right whitespace-nowrap align-top">
        <SessionActions controls={controls} variant="table" />
      </td>
    </tr>
  )
}

// ── Mobile card ──────────────────────────────────────────────────────────────
// Phone-friendly equivalent of one SessionRow. The desktop table is 1400px wide
// with a 3-row banded header (Start/End of Duty), which can't be panned
// comfortably on a phone — so on <md we stack each session as a card with the
// Start-of-Duty / End-of-Duty legs side by side.

function SessionLeg({
  label,
  leg,
  missing,
}: {
  label: string
  leg: Session['start']
  missing: { text: string; tone: 'red' | 'amber' }
}) {
  if (!leg) {
    const tone = missing.tone === 'red'
      ? 'bg-red-100 text-red-800 border-red-200'
      : 'bg-amber-100 text-amber-800 border-amber-200'
    return (
      <div className="rounded-lg bg-gray-50 p-2">
        <p className="text-[10px] uppercase tracking-wide text-gray-400 mb-1">{label}</p>
        <span className={`inline-flex px-2 py-0.5 rounded-full text-[11px] font-medium border ${tone}`}>{missing.text}</span>
      </div>
    )
  }
  const risk = computeTamperRisk({
    latitude: leg.latitude, longitude: leg.longitude,
    photoUrl: leg.photo_url, isOnDuty: true,
  })
  const photoLink = photoHref(leg.photo_url)
  return (
    <div className="rounded-lg bg-gray-50 p-2 space-y-1">
      <p className="text-[10px] uppercase tracking-wide text-gray-400">{label}</p>
      <p className="text-xs text-gray-700"><PhtDateTime value={leg.submitted_at} preset="medium" fallback={''} /></p>
      <div className="flex items-center gap-2 flex-wrap text-xs">
        {leg.photo_url && leg.photo_lost_at ? (
          <LostPhotoNote reason={leg.photo_lost_reason as PhotoLostReason} />
        ) : photoLink ? (
          <a href={photoLink} target="_blank" rel="noreferrer" className={`inline-flex items-center text-blue-600 hover:underline ${TAP_MD}`}>Photo</a>
        ) : (
          <span className="text-gray-300">No photo</span>
        )}
        <TamperRiskBadge risk={risk} verifiedFallback={true} />
      </div>
      {leg.latitude != null && leg.longitude != null && (
        <p className="text-[10px] text-gray-400 tabular-nums">{leg.latitude.toFixed(4)}, {leg.longitude.toFixed(4)}</p>
      )}
    </div>
  )
}

export function SessionCard({
  session,
  index,
  canSeeAll,
  controls,
}: {
  session: Session
  index: number
  canSeeAll: boolean
  controls: SessionControls
}) {
  const { kind, owner, detachment, sa_name, shift, hours_rendered, start, end, day_off, is_open, is_orphan_end } = session
  const canEdit = controls.bulkSelectable

  const toneBorder = is_open ? 'border-amber-300' : is_orphan_end ? 'border-red-300' : 'border-gray-200'

  return (
    <div className={`rounded-xl border ${toneBorder} bg-white p-4 shadow-sm`}>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          {canSeeAll && (
            <p className="text-sm font-semibold text-gray-900">
              {owner.full_name}
              {owner.guard_code && <span className="ml-1.5 text-[10px] font-mono text-gray-400">{owner.guard_code}</span>}
            </p>
          )}
          <p className="text-sm text-gray-700">{detachment?.name ?? '—'}</p>
          {detachment?.city && <p className="text-xs text-gray-400">{detachment.city}</p>}
          {sa_name && <p className="text-xs text-gray-400">SA: {sa_name}</p>}
        </div>
        <div className="flex flex-col items-end gap-1 shrink-0">
          {shift && (
            <span className={`inline-flex px-2.5 py-0.5 rounded-full text-[11px] font-medium ${SHIFT_BADGE[shift] ?? 'bg-gray-100 text-gray-600'}`}>{shift}</span>
          )}
          {hours_rendered != null && <span className="text-xs font-mono text-gray-700">{hours_rendered}h</span>}
        </div>
      </div>

      {kind === 'day_off' ? (
        <div className="mt-3 flex items-center gap-2 flex-wrap">
          <span className="inline-flex px-2.5 py-1 rounded-full text-xs font-medium bg-blue-100 text-blue-800 border border-blue-200">Day-off</span>
          <span className="text-xs text-gray-600"><PhtDateTime value={day_off!.submitted_at} preset="medium" fallback={''} /></span>
        </div>
      ) : (
        <div className="mt-3 grid grid-cols-2 gap-2">
          <SessionLeg label="Start of Duty" leg={start} missing={{ text: 'Missing Start', tone: 'red' }} />
          <SessionLeg label="End of Duty" leg={end} missing={{ text: 'Pending End ⚠', tone: 'amber' }} />
        </div>
      )}

      <div className="mt-3 flex items-center justify-between border-t border-gray-100 pt-2.5">
        <span className="inline-flex items-center text-[11px] text-gray-400 tabular-nums">
          <SessionSelectCheckbox sessionKey={session.key} canEdit={canEdit} />#{index + 1}
        </span>
        <SessionActions controls={controls} variant="card" />
      </div>
    </div>
  )
}
