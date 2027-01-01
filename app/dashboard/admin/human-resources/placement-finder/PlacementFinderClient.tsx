'use client'
import { useState, useRef, useTransition, useMemo } from 'react'
import { cn } from '@/lib/utils'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { findPlacements, saveAsApplicant, loadCrewExperienceBands, type FindPlacementsResult } from './actions'
import { PlacementMapDynamic } from './PlacementMap.dynamic'
import { SiteCard } from './SiteCard'
import { EDUCATION_LEVELS } from '@/lib/screening/education'
import { ageOnDate } from '@/lib/screening/age'
import { BANDS, BAND_COLORS, BAND_LABELS } from '@/lib/experience/constants'
import type { RankedPlacementSite } from '@/lib/placement/types'
import { useToday } from '@/lib/datetime/today-context'

type Origin = { lat: number; lng: number; label: string; precision: string }
type ApplicantDraft = { open: boolean; first: string; last: string; contact: string }

export function PlacementFinderClient({ canEdit, initialEmployeeId, initialEmployeeLabel }: {
  canEdit: boolean
  initialEmployeeId?: string | null
  initialEmployeeLabel?: string | null
}) {
  const today = useToday() // server-computed PHT day for the age preview
  const [mode, setMode] = useState<'address' | 'maps' | 'pin'>('address')
  const [address, setAddress] = useState('')
  const [pinned, setPinned] = useState<{ lat: number; lng: number } | null>(null)
  const [employeeId] = useState<string | null>(initialEmployeeId ?? null)
  const [origin, setOrigin] = useState<Origin | null>(null)
  const [sites, setSites] = useState<RankedPlacementSite[]>([])
  const [searchedGuardYears, setSearchedGuardYears] = useState<number | null>(null)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [pending, start] = useTransition()

  const [stage2, setStage2] = useState(false)
  const [birthDate, setBirthDate] = useState('')
  const [heightFt, setHeightFt] = useState('')
  const [heightIn, setHeightIn] = useState('')
  const [education, setEducation] = useState('')

  const [onlyNeed, setOnlyNeed] = useState(true)
  const [onlyQualified, setOnlyQualified] = useState(false)
  const [groupSites, setGroupSites] = useState(true)
  const [pinMode, setPinMode] = useState<'default' | 'experience'>('default')
  const [bandByDet, setBandByDet] = useState<Record<string, string> | null>(null)
  // Held here, not in SaveApplicantBlock: a search that cannot load unmounts the block.
  const [draft, setDraft] = useState<ApplicantDraft>({ open: false, first: '', last: '', contact: '' })

  function credentials() {
    if (!stage2) return null
    return {
      birth_date: birthDate || null,
      height_feet: heightFt ? Number(heightFt) : null,
      height_inches: heightIn ? Number(heightIn) : null,
      educational_attainment: education || null,
    }
  }

  // Monotonic request id — only the latest search's results are applied, so
  // rapid re-clicks can't land stale results out of order.
  const reqSeq = useRef(0)

  function run(pinOverride?: { lat: number; lng: number }) {
    setError(null)
    const coords = pinOverride ?? (mode === 'pin' ? pinned : null)
    const seq = ++reqSeq.current
    start(async () => {
      const res: FindPlacementsResult = await findPlacements({
        address: employeeId || mode === 'pin' ? null : address,
        employeeId,
        lat: coords?.lat ?? null,
        lng: coords?.lng ?? null,
        credentials: credentials(),
      })
      if (seq !== reqSeq.current) return // superseded by a newer search
      if ('error' in res) {
        setError(res.error)
        // The previous search's matches must not stay saveable under a new location; only a searched pin stays on the map.
        setSites([])
        setSelectedId(null)
        setSearchedGuardYears(null)
        setOrigin(coords ? { ...coords, label: 'Pinned location', precision: 'manual' } : null)
        return
      }
      setOrigin(res.origin)
      setSites(res.sites)
      setSearchedGuardYears(res.searchedGuardYears)
      setSelectedId(res.sites[0]?.detachmentId ?? null)
    })
  }

  // Pin-to-map: clicking the map drops the origin pin and finds placements.
  // Drop the pin OPTIMISTICALLY (same coords the action will resolve) so it
  // shows the instant you click, even while the slower search runs.
  function handleMapClick(lat: number, lng: number) {
    setPinned({ lat, lng })
    setOrigin({ lat, lng, label: 'Pinned location', precision: 'manual' })
    run({ lat, lng })
  }

  // Memoized: a new list on every key press makes the map refit and lose the user's view.
  const shown = useMemo(
    () => sites.filter((s) => (!onlyNeed || s.need.need > 0) && (!onlyQualified || !s.screening || s.screening.pass)),
    [sites, onlyNeed, onlyQualified],
  )

  // Consolidate same-cluster sites into one card (the nearest member represents
  // the group; `shown` is distance-sorted so the first per cluster is nearest).
  // Toggle off to list every individual detachment record.
  const displayed = groupSites
    ? shown.filter((s, i) => {
        const k = s.clusterKey ?? s.detachmentId
        return shown.findIndex((o) => (o.clusterKey ?? o.detachmentId) === k) === i
      })
    : shown

  return (
    <div className="grid gap-4 lg:grid-cols-[420px_1fr]">
      <div className="space-y-4">
        <div className="rounded-lg border bg-white p-4 space-y-3">
          <label className="block text-sm font-medium">Applicant location</label>
          {employeeId ? (
            <div className="rounded bg-gray-50 px-3 py-2 text-sm">{initialEmployeeLabel ?? 'Selected employee'}</div>
          ) : (
            <>
              <div className="flex gap-1 rounded-lg border bg-gray-50 p-0.5 text-xs">
                {([['address', 'Address'], ['maps', 'Maps link'], ['pin', 'Pin to map']] as const).map(([m, label]) => (
                  <button
                    key={m}
                    type="button"
                    onClick={() => setMode(m)}
                    className={cn(TAP_MD, 'flex-1 rounded px-2 py-1.5 font-medium', mode === m ? 'bg-blue-600 text-white' : 'text-gray-600 hover:bg-gray-200')}
                  >
                    {label}
                  </button>
                ))}
              </div>
              {mode === 'address' && (
                <input
                  value={address}
                  onChange={(e) => setAddress(e.target.value)}
                  placeholder="Street, City — e.g. Ayala Ave, Makati"
                  className={cn(TAP_MD, 'w-full rounded border px-3 py-2 text-base md:text-sm')}
                />
              )}
              {mode === 'maps' && (
                <input
                  value={address}
                  onChange={(e) => setAddress(e.target.value)}
                  placeholder="Paste a Google Maps link"
                  className={cn(TAP_MD, 'w-full rounded border px-3 py-2 text-base md:text-sm')}
                />
              )}
              {mode === 'pin' && (
                <div className="rounded border border-blue-200 bg-blue-50 px-3 py-2 text-xs text-blue-800">
                  {pinned ? (
                    <>Pinned at <b>{pinned.lat.toFixed(5)}, {pinned.lng.toFixed(5)}</b>. Click the map to move it.</>
                  ) : (
                    'Click the map to drop a pin.'
                  )}{' '}
                  Click a site pin to view it; to drop the pin <i>over</i> a site pin, right-click it or use its &ldquo;Drop pin here&rdquo; button.
                </div>
              )}
            </>
          )}

          <label className={cn(TAP_MD, 'flex items-center gap-2 text-sm')}>
            {/* tap-ok: native checkbox — the wrapping <label> above is the 44px-tall row and forwards the tap */}
            <input type="checkbox" checked={stage2} onChange={(e) => setStage2(e.target.checked)} />
            Screen credentials (Stage 2)
          </label>

          {stage2 && (
            <div className="grid grid-cols-2 gap-2">
              <label className="text-xs">Birth date
                <input type="date" value={birthDate} onChange={(e) => setBirthDate(e.target.value)} className={cn(TAP_MD, 'mt-1 w-full rounded border px-2 py-1 text-base md:text-sm')} />
                {birthDate && <span className="text-[11px] text-gray-500">age {ageOnDate(birthDate, today)}</span>}
              </label>
              <label className="text-xs">Education
                <select value={education} onChange={(e) => setEducation(e.target.value)} className={cn(TAP_SELECT_MD, 'mt-1 w-full rounded border px-2 py-1 text-base md:text-sm')}>
                  <option value="">—</option>
                  {EDUCATION_LEVELS.map((l) => <option key={l} value={l}>{l}</option>)}
                </select>
              </label>
              <label className="text-xs">Height ft
                <input type="number" value={heightFt} onChange={(e) => setHeightFt(e.target.value)} className={cn(TAP_MD, 'mt-1 w-full rounded border px-2 py-1 text-base md:text-sm')} />
              </label>
              <label className="text-xs">Height in
                <input type="number" value={heightIn} onChange={(e) => setHeightIn(e.target.value)} className={cn(TAP_MD, 'mt-1 w-full rounded border px-2 py-1 text-base md:text-sm')} />
              </label>
            </div>
          )}

          <button onClick={() => run()} disabled={pending} className={cn(TAP_MD, 'w-full rounded bg-blue-600 px-3 py-2 text-sm font-medium text-white disabled:opacity-50')}>
            {pending ? 'Finding…' : 'Find placements'}
          </button>
          {error && <p className="text-sm text-red-600">{error}</p>}
        </div>

        {sites.length > 0 && (
          <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs">
            <label className={cn(TAP_MD, 'flex items-center gap-1')}>
              {/* tap-ok: native checkbox — the wrapping <label> above is the 44px-tall row and forwards the tap */}
              <input type="checkbox" checked={onlyNeed} onChange={(e) => setOnlyNeed(e.target.checked)} />Only hiring need
            </label>
            {stage2 && (
              <label className={cn(TAP_MD, 'flex items-center gap-1')}>
                {/* tap-ok: native checkbox — the wrapping <label> above is the 44px-tall row and forwards the tap */}
                <input type="checkbox" checked={onlyQualified} onChange={(e) => setOnlyQualified(e.target.checked)} />Only qualified
              </label>
            )}
            <label className={cn(TAP_MD, 'flex items-center gap-1')} title="Treat sites under one Detachment Commander / SA in the same area as a single consolidated detachment">
              {/* tap-ok: native checkbox — the wrapping <label> above is the 44px-tall row and forwards the tap */}
              <input type="checkbox" checked={groupSites} onChange={(e) => setGroupSites(e.target.checked)} />Group consolidated
            </label>
            <span className="ml-auto text-gray-500">{displayed.length} {groupSites ? 'groups' : 'sites'}</span>
          </div>
        )}

        {pending && (
          <div className="flex items-center gap-2 rounded-lg border bg-gray-50 px-3 py-2 text-xs text-gray-600">
            <span className="size-3.5 animate-spin rounded-full border-2 border-gray-300 border-t-blue-600" aria-hidden />
            Finding nearby sites…
          </div>
        )}

        <ul className={`space-y-2 ${pending ? 'opacity-60 transition-opacity' : ''}`}>
          {displayed.map((s) => {
            const siblings = groupSites ? s.clusterMemberNames.filter((n) => n !== s.name) : []
            return (
            <li key={s.detachmentId}>
              <SiteCard
                site={s}
                selected={selectedId === s.detachmentId}
                onSelect={() => setSelectedId(s.detachmentId)}
                groupNames={siblings.length > 0 ? siblings : undefined}
                searchedGuardYears={searchedGuardYears}
              />
            </li>
            )
          })}
        </ul>

        {canEdit && origin && sites.length > 0 && !employeeId && (
          <SaveApplicantBlock draft={draft} setDraft={setDraft} origin={origin} address={address} matched={shown} stage2={stage2}
            credentials={{ birthDate, heightFt, heightIn, education }} searching={pending} />
        )}
      </div>

      <div className="space-y-2">
        <div className="flex items-center gap-2 text-xs">
          <span className="text-gray-500">Pins:</span>
          <button
            type="button"
            onClick={() => setPinMode('default')}
            aria-pressed={pinMode === 'default'}
            className={cn(TAP_MD, 'px-2 py-0.5 rounded', pinMode === 'default' ? 'bg-blue-600 text-white' : 'bg-gray-100 text-gray-700')}
          >
            Need
          </button>
          <button
            type="button"
            onClick={async () => {
              setPinMode('experience')
              if (bandByDet === null) {
                const b = await loadCrewExperienceBands()
                setBandByDet(b)
              }
            }}
            aria-pressed={pinMode === 'experience'}
            className={cn(TAP_MD, 'px-2 py-0.5 rounded', pinMode === 'experience' ? 'bg-blue-600 text-white' : 'bg-gray-100 text-gray-700')}
          >
            Crew experience
          </button>
        </div>
        {pinMode === 'experience' && (
          <div className="flex flex-wrap items-center gap-2 text-[11px] text-gray-600">
            {BANDS.map((b) => (
              <span key={b} className="inline-flex items-center gap-1">
                <span className="inline-block w-3 h-3 rounded-full" style={{ backgroundColor: BAND_COLORS[b] }} />
                {BAND_LABELS[b]}
              </span>
            ))}
          </div>
        )}
        <div className="h-[70dvh] overflow-hidden rounded-lg border">
          <PlacementMapDynamic
            origin={origin}
            sites={shown}
            selectedId={selectedId}
            onSelect={setSelectedId}
            stage={stage2 ? 2 : 1}
            onMapClick={!employeeId && mode === 'pin' ? handleMapClick : undefined}
            loading={pending}
            autoFit={mode !== 'pin'}
            colorMode={pinMode}
            experienceBandByDet={bandByDet ?? undefined}
          />
        </div>
      </div>
    </div>
  )
}

function SaveApplicantBlock({ draft, setDraft, origin, address, matched, stage2, credentials, searching }: {
  draft: ApplicantDraft
  setDraft: (draft: ApplicantDraft) => void
  origin: Origin
  address: string
  matched: RankedPlacementSite[]
  stage2: boolean
  credentials: { birthDate: string; heightFt: string; heightIn: string; education: string }
  searching: boolean // the pin may already be new while `matched` is still the last search's
}) {
  const { open, first, last, contact } = draft
  const [msg, setMsg] = useState<string | null>(null)
  const [pending, start] = useTransition()

  function save() {
    if (searching) return
    setMsg(null)
    start(async () => {
      const res = await saveAsApplicant({
        first_name: first, last_name: last, contact_number: contact || null,
        birth_date: stage2 ? credentials.birthDate || null : null,
        height_feet: stage2 && credentials.heightFt ? Number(credentials.heightFt) : null,
        height_inches: stage2 && credentials.heightIn ? Number(credentials.heightIn) : null,
        educational_attainment: stage2 ? credentials.education || null : null,
        address_text: address || origin.label,
        origin: { lat: origin.lat, lng: origin.lng, precision: origin.precision },
        matched,
      })
      if ('error' in res) { setMsg(res.error); return }
      window.location.href = `/dashboard/admin/human-resources/employees/${res.employeeId}`
    })
  }

  if (!open) return <button onClick={() => setDraft({ ...draft, open: true })} className={cn(TAP_MD, 'w-full rounded border border-dashed py-2 text-sm text-gray-600')}>Save as applicant…</button>
  return (
    <div className="rounded-lg border bg-white p-4 space-y-2">
      <div className="text-sm font-medium">Save as applicant (for interview)</div>
      <div className="grid grid-cols-2 gap-2">
        <input value={first} onChange={(e) => setDraft({ ...draft, first: e.target.value })} placeholder="First name" className={cn(TAP_MD, 'rounded border px-2 py-1 text-base md:text-sm')} />
        <input value={last} onChange={(e) => setDraft({ ...draft, last: e.target.value })} placeholder="Last name" className={cn(TAP_MD, 'rounded border px-2 py-1 text-base md:text-sm')} />
      </div>
      <input value={contact} onChange={(e) => setDraft({ ...draft, contact: e.target.value })} placeholder="Contact number" className={cn(TAP_MD, 'w-full rounded border px-2 py-1 text-base md:text-sm')} />
      <button onClick={save} disabled={searching || pending || !first || !last} className={cn(TAP_MD, 'w-full rounded bg-green-600 px-3 py-2 text-sm font-medium text-white disabled:opacity-50')}>
        {pending ? 'Saving…' : searching ? 'Finding nearby sites…' : 'Create applicant'}
      </button>
      {msg && <p className="text-sm text-red-600">{msg}</p>}
    </div>
  )
}
