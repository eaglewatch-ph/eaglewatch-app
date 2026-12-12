'use client'

import { useMemo, useState, useEffect } from 'react'
import { useRouter, useSearchParams } from 'next/navigation'
import { useUrlParams } from '@/lib/use-url-params'
import SearchableSelect from '@/components/SearchableSelect'
import { SupervisorNotificationsBell } from '@/components/supervisors-portal/SupervisorNotificationsBell'
import { useSessionOwnerState } from '@/lib/offline/use-session-owner'
import { TAP_MD } from '@/lib/ui/tap-target'
import { PORTAL_BASE } from './portal-nav-config'

type Detachment = { id: string; name: string; status: string; clientId: string | null; clientName: string | null }
type Supervisor = { id: string; fullName: string; employeeType: string; detachmentIds: string[] }
type Client = { id: string; name: string }

export default function SupervisorsPortalHeader({
  detachments,
  supervisors = [],
  clients = [],
  isAdmin,
  isSupervisor,
  userId,
}: {
  detachments: Detachment[]
  supervisors?: Supervisor[]
  clients?: Client[]
  isAdmin: boolean
  isSupervisor: boolean
  /**
   * The viewer. The bell lists and counts only their own notifications, and the pickers below (the
   * detachment, supervisor and client lists, the role line) render only while the session cookie, read
   * now, names this user: a page shell the service worker cached for one account can be opened by another
   * on a shared phone (same gate as AccountMenu). Server HTML and the first client render carry none of
   * it, only a data-free placeholder of the same shape (no layout shift); a doubtful read ('covered')
   * hides them without unmounting.
   */
  userId: string
}) {
  const owner = useSessionOwnerState(userId)
  const covered = owner === 'covered'
  const shown = owner === 'open' || covered
  const router = useRouter()
  const params = useSearchParams()
  const { writeParams } = useUrlParams()
  const currentDetachmentId  = params.get('det') ?? ''
  const currentSupervisorId  = params.get('sup') ?? ''
  const currentClientId      = params.get('client') ?? ''
  const viewingAsOfficerId   = isAdmin ? (params.get('view') ?? '') : ''
  const viewingAsOfficer     = isAdmin && !!viewingAsOfficerId
  const effectiveIsAdmin     = isAdmin && !viewingAsOfficer

  const [pendingDet, setPendingDet]       = useState<string>(currentDetachmentId)
  const [pendingSup, setPendingSup]       = useState<string>(currentSupervisorId)
  const [pendingClient, setPendingClient] = useState<string>(currentClientId)

  useEffect(() => { setPendingDet(currentDetachmentId) }, [currentDetachmentId])
  useEffect(() => { setPendingSup(currentSupervisorId) }, [currentSupervisorId])
  useEffect(() => { setPendingClient(currentClientId) }, [currentClientId])

  // Detachments filtered by officer preview, chosen supervisor (admin only), and client
  const visibleDetachments = useMemo(() => {
    let list = detachments
    if (viewingAsOfficer && viewingAsOfficerId) {
      const officer = supervisors.find((s) => s.id === viewingAsOfficerId)
      if (officer) {
        const allow = new Set(officer.detachmentIds)
        list = list.filter((d) => allow.has(d.id))
      }
    } else if (effectiveIsAdmin && pendingSup) {
      const sup = supervisors.find((s) => s.id === pendingSup)
      if (sup) {
        const allow = new Set(sup.detachmentIds)
        list = list.filter((d) => allow.has(d.id))
      }
    }
    if (pendingClient) list = list.filter((d) => d.clientId === pendingClient)
    return list
  }, [effectiveIsAdmin, viewingAsOfficer, viewingAsOfficerId, pendingSup, pendingClient, detachments, supervisors])

  // If pending supervisor changes and current pendingDet is no longer in visible list, clear it
  useEffect(() => {
    if (pendingDet && !visibleDetachments.some((d) => d.id === pendingDet)) {
      setPendingDet('')
    }
  }, [visibleDetachments, pendingDet])

  // Picking any scope (supervisor / detachment / client / view-as) routes to the
  // Dashboard so "look up a supervisor" consistently lands on their at-a-glance
  // overview, regardless of which tab you were on. The tabs then carry the scope
  // forward (portalScopeQuery) so you can drill into Roster/DMC for that scope.
  function apply() {
    const next = new URLSearchParams(params.toString())
    if (pendingDet) next.set('det', pendingDet); else next.delete('det')
    if (effectiveIsAdmin) {
      if (pendingSup) next.set('sup', pendingSup); else next.delete('sup')
    }
    if (pendingClient) next.set('client', pendingClient); else next.delete('client')
    router.push(`${PORTAL_BASE}?${next.toString()}`)
  }

  // Unlike its four siblings above/below (apply/applySupFilter/applyDetFilter/
  // View-As-Officer), which deliberately bounce to the hardcoded PORTAL_BASE,
  // Clear targets whatever supervisors-portal route is current — a genuine
  // same-route write, so it goes through useUrlParams to avoid racing a
  // sibling control's in-flight change (e.g. DetachmentBubblePicker on /roster).
  function clear() {
    setPendingSup('')
    setPendingDet('')
    setPendingClient('')
    writeParams((next) => {
      next.delete('det')
      next.delete('sup')
      next.delete('client')
      next.delete('type')
    }, { push: true })
  }

  const hasAnyFilter =
    !!(pendingSup || pendingDet || pendingClient ||
       currentDetachmentId || currentSupervisorId || currentClientId)

  const pendingDiffers =
    pendingDet !== currentDetachmentId ||
    pendingClient !== currentClientId

  function applySupFilter(supValue: string) {
    setPendingSup(supValue)
    setPendingDet('')
    const next = new URLSearchParams(params.toString())
    if (supValue) next.set('sup', supValue); else next.delete('sup')
    next.delete('det')
    router.push(`${PORTAL_BASE}?${next.toString()}`)
  }

  // Detachment pick auto-navigates the same way Supervisor does — saves the
  // supervisor a trip to the Apply button (especially on mobile).
  function applyDetFilter(detValue: string) {
    setPendingDet(detValue)
    const next = new URLSearchParams(params.toString())
    if (detValue) next.set('det', detValue); else next.delete('det')
    router.push(`${PORTAL_BASE}?${next.toString()}`)
  }

  const viewingOfficer = viewingAsOfficerId ? supervisors.find((s) => s.id === viewingAsOfficerId) : null
  const roleLabel = viewingOfficer
    ? `${viewingOfficer.fullName} (preview)`
    : isAdmin ? 'Admin' : isSupervisor ? 'Supervisor' : ''

  // When previewing as an officer, restrict client list to only clients in that officer's detachments
  const visibleClients = useMemo(() => {
    if (!viewingAsOfficer || !viewingOfficer) return clients
    const allow = new Set(viewingOfficer.detachmentIds)
    const officerClientIds = new Set(
      detachments.filter((d) => allow.has(d.id)).map((d) => d.clientId).filter(Boolean)
    )
    return clients.filter((c) => officerClientIds.has(c.id))
  }, [viewingAsOfficer, viewingOfficer, detachments, clients])

  // Which cells and buttons exist. The real controls and the pending placeholder both read this one list,
  // so the placeholder can never reserve a different number of grid rows than the header that replaces it.
  const show = {
    client: visibleClients.length > 0,
    supervisor: effectiveIsAdmin,
    viewAs: isAdmin && supervisors.length > 0,
    clear: effectiveIsAdmin,
  }
  const placeholderCells = 1 + [show.client, show.supervisor, show.viewAs].filter(Boolean).length

  // Style: dark navy bar; inputs use white background with dark text for high contrast.
  const labelCls = 'flex flex-col gap-1 min-w-0'
  const labelSpanCls = 'text-[11px] font-semibold text-blue-200 uppercase tracking-wide'
  const buttonCls = 'h-10 rounded-md px-4 text-sm font-semibold whitespace-nowrap'

  return (
    <div className="bg-[#0b2545] text-white px-4 md:px-6 py-4 space-y-3">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h1 className="text-lg font-bold tracking-wide uppercase leading-tight">Supervisors Portal</h1>
          {owner === 'pending' && (isAdmin || isSupervisor) && (
            <span className="mt-1 block h-3 w-24 animate-pulse rounded bg-white/10" aria-hidden="true" />
          )}
          {shown && roleLabel && (
            <p hidden={covered} className="text-xs text-blue-200 opacity-90 mt-0.5">{roleLabel} view</p>
          )}
        </div>
        <SupervisorNotificationsBell userId={userId} />
      </div>

      {owner === 'pending' && (
        // Data-free placeholder, same grid and button row, sized only from `show` (the flags the real controls use).
        // Fields carry the real trigger's TAP_MD floor and the label the real label's line box (nbsp), so heights match.
        <div data-portal-filters="pending" aria-hidden="true" className="space-y-3">
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-5 gap-3">
            {Array.from({ length: placeholderCells }, (_, i) => (
              <div key={i} data-portal-cell className="flex flex-col gap-1 min-w-0">
                <span className="w-20 animate-pulse rounded bg-white/10 text-[11px] select-none">&nbsp;</span>
                <span className={`h-10 animate-pulse rounded-md bg-white/10 ${TAP_MD}`} />
              </div>
            ))}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <span data-portal-button className="h-10 flex-1 sm:flex-initial sm:w-20 animate-pulse rounded-md bg-white/10" />
            {show.clear && <span data-portal-button className="h-10 flex-1 sm:flex-initial sm:w-20 animate-pulse rounded-md bg-white/10" />}
          </div>
        </div>
      )}

      {shown && (
      <div data-portal-filters={owner} hidden={covered} inert={covered} className="space-y-3">
      {/* Filter grid — stacks on mobile, two-up on small tablets, fans out on
          larger screens. Order: Client, Detachment, Supervisor, Type, View As Officer. */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-5 gap-3">
        {show.client && (
          <label className={labelCls}>
            <span className={labelSpanCls}>Client</span>
            <SearchableSelect
              value={pendingClient}
              onChange={setPendingClient}
              options={visibleClients.map((c) => ({ value: c.id, label: c.name }))}
              placeholder="— all clients —"
            />
          </label>
        )}

        <label className={labelCls}>
          <span className={labelSpanCls}>Detachment</span>
          <SearchableSelect
            value={pendingDet}
            onChange={applyDetFilter}
            options={visibleDetachments.map((d) => ({ value: d.id, label: d.name }))}
            placeholder={isAdmin ? '— pick a detachment —' : '— pick one —'}
          />
        </label>

        {show.supervisor && (
          <label className={labelCls}>
            <span className={labelSpanCls}>Supervisor</span>
            <SearchableSelect
              value={pendingSup}
              onChange={applySupFilter}
              options={supervisors.map((s) => ({
                value: s.id,
                label: s.fullName,
                hint: `${s.employeeType === 'sa' ? 'SA' : 'Supervisor'} · ${s.detachmentIds.length}`,
              }))}
              placeholder="— all supervisors —"
            />
          </label>
        )}

        {show.viewAs && (
          <label className={labelCls}>
            <span className={labelSpanCls}>View As Officer</span>
            <SearchableSelect
              value={viewingAsOfficerId}
              onChange={(v) => {
                const next = new URLSearchParams(params.toString())
                if (v) next.set('view', v); else next.delete('view')
                next.delete('det')
                next.delete('sup')
                next.delete('client')
                router.push(`${PORTAL_BASE}?${next.toString()}`)
              }}
              options={supervisors.map((s) => ({
                value: s.id,
                label: s.fullName,
                hint: s.employeeType === 'sa' ? 'SA' : 'Supervisor',
              }))}
              placeholder="— All (Admin view) —"
              highlight={!!viewingAsOfficerId}
            />
          </label>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={apply}
          disabled={!pendingDiffers}
          className={`${buttonCls} flex-1 sm:flex-initial text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed`}
        >
          Apply
        </button>
        {show.clear && (
          <button
            type="button"
            onClick={clear}
            disabled={!hasAnyFilter}
            className={`${buttonCls} flex-1 sm:flex-initial font-medium text-white border border-white/30 bg-transparent hover:bg-white/10 disabled:opacity-40 disabled:cursor-not-allowed`}
          >
            Clear
          </button>
        )}
      </div>
      </div>
      )}
    </div>
  )
}
