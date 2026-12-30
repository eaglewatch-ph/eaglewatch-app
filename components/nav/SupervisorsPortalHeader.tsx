'use client'

import { useState } from 'react'
import { usePathname, useRouter, useSearchParams } from 'next/navigation'
import { useUrlParams } from '@/lib/use-url-params'
import SearchableSelect from '@/components/SearchableSelect'
import { Switch } from '@/components/ui/switch'
import PortalSitePicker from '@/components/nav/PortalSitePicker'
import { SupervisorNotificationsBell } from '@/components/supervisors-portal/SupervisorNotificationsBell'
import { useSessionOwnerState } from '@/lib/offline/use-session-owner'
import { TAP_MD } from '@/lib/ui/tap-target'
import { applyScopePick, portalPickPath } from './portal-nav-config'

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
  const pathname = usePathname()
  const params = useSearchParams()
  const { writeParams } = useUrlParams()

  // A pick shows at once: the URL only moves when the new page arrives. Dropped as soon as the page or query changes
  // (a tab pressed meanwhile carries the old query to another page).
  const query = params.toString()
  const live = `${pathname}?${query}`
  const [picked, setPicked] = useState<{ from: string; to: string } | null>(null)
  if (picked && picked.from !== live) setPicked(null)
  const current = new URLSearchParams(picked?.from === live ? picked.to : query)

  const detId = current.get('det') ?? ''
  const clientId = current.get('client') ?? ''
  const view = isAdmin ? (current.get('view') ?? '') : ''
  const officerId = view === 'supervisor' ? '' : view
  // One Supervisor picker over two params: ?sup= shows their sites, ?view= also hides the admin controls.
  const supervisorId = (isAdmin ? current.get('sup') : null) || officerId
  const asTheySee = !!view
  const chosen = supervisors.find((s) => s.id === supervisorId) ?? null
  const viewingOfficer = officerId ? (supervisors.find((s) => s.id === officerId) ?? null) : null
  // A supervisor with a single site has nothing to pick: the header just names it.
  const oneSite = !isAdmin && detachments.length === 1

  const sitesOf = (ids: string[]) => {
    const allow = new Set(ids)
    return detachments.filter((d) => allow.has(d.id))
  }
  const supervisorSites = chosen ? sitesOf(chosen.detachmentIds) : detachments
  const visibleDetachments = clientId ? supervisorSites.filter((d) => d.clientId === clientId) : supervisorSites
  const clientIds = new Set(supervisorSites.map((d) => d.clientId))
  const visibleClients = chosen ? clients.filter((c) => clientIds.has(c.id)) : clients

  // A several-sites selection (?dets=) applies on every tab, so the admin's single picker says so instead of looking empty.
  const dets = current.get('dets') ?? ''
  const selectedIds = new Set(dets.split(','))
  const selectedCount = visibleDetachments.filter((d) => selectedIds.has(d.id)).length

  // A one-site supervisor has no pickers, so a link naming another site or client (an old notification, a changed
  // assignment) needs its own way out.
  const staleLink = oneSite && (
    (!!detId && detId !== detachments[0].id) ||
    (!!clientId && clientId !== detachments[0].clientId) ||
    (!!dets && !selectedIds.has(detachments[0].id))
  )
  const hasFilters = !oneSite || staleLink

  function pick(change: Record<string, string | null>) {
    const next = new URLSearchParams(current.toString())
    applyScopePick(next, change)
    setPicked({ from: live, to: next.toString() })
    const path = portalPickPath(pathname)
    if (path === pathname) writeParams((sp) => applyScopePick(sp, change), { push: true })
    else router.push(next.size ? `${path}?${next}` : path)
  }

  function pickClient(value: string) {
    const keepsDet = !value || detachments.some((d) => d.id === detId && d.clientId === value)
    pick(keepsDet ? { client: value || null } : { client: value || null, det: null })
  }

  function pickSupervisor(value: string) {
    const sites = supervisors.find((s) => s.id === value)?.detachmentIds
    const change: Record<string, string | null> = { det: null }
    // A client the new supervisor has no site of would leave an empty page.
    if (clientId && sites && !sitesOf(sites).some((d) => d.clientId === clientId)) change.client = null
    if (officerId) Object.assign(change, { view: value || null, sup: null })
    else change.sup = value || null
    pick(change)
  }

  function setAsTheySee(on: boolean) {
    pick(on
      ? { view: supervisorId, sup: null, det: detId || null }
      : { sup: supervisorId, view: null, det: detId || null })
  }

  function clear() {
    pick({ det: null, sup: null, client: null, view: null, type: null })
  }

  const hasAnyFilter = ['det', 'dets', 'sup', 'client', 'view', 'type'].some((k) => current.get(k))
  const roleLabel = viewingOfficer
    ? `${viewingOfficer.fullName} (preview)`
    : isAdmin ? 'Admin' : isSupervisor ? 'Supervisor' : ''

  // Which cells and buttons exist. The real controls and the pending placeholder both read this one list,
  // so the placeholder can never reserve a different number of grid rows than the header that replaces it.
  const show = {
    detachment: !oneSite,
    client: !oneSite && visibleClients.length > 0,
    supervisor: isAdmin && supervisors.length > 0,
    asTheySee: !!chosen && isAdmin,
    // Nothing picked = nothing to clear, so the button (a whole row on a phone) is not there.
    clear: oneSite ? staleLink : hasAnyFilter,
  }
  const placeholderCells = [show.detachment, show.client, show.supervisor].filter(Boolean).length

  // Style: dark navy bar; inputs use white background with dark text for high contrast.
  // Desktop: pickers, switch and Clear share one row. Phone: pickers two-up, the buttons on a row of their own.
  const barCls = 'flex flex-col gap-2 lg:flex-row lg:items-end lg:gap-3'
  const gridCls = 'grid grid-cols-2 lg:grid-cols-3 gap-2 lg:w-full lg:max-w-3xl'
  const buttonsCls = 'flex flex-wrap items-center gap-2'
  const fieldCls = 'flex flex-col gap-1 min-w-0'
  const labelCls = 'text-xs font-semibold text-blue-200 uppercase tracking-wide'

  return (
    <div className="bg-[#0b2545] text-white px-4 md:px-6 py-2 md:py-3 space-y-2">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-base md:text-lg font-bold tracking-wide uppercase leading-tight">Supervisors Portal</h1>
          {owner === 'pending' && (isAdmin || isSupervisor) && (
            <span data-portal-line="pending" className="mt-0.5 block h-4 w-24 animate-pulse rounded bg-white/10" aria-hidden="true" />
          )}
          {shown && (oneSite || roleLabel) && (
            <p hidden={covered} className="text-xs text-blue-200 opacity-90 mt-0.5 break-words">
              {oneSite ? detachments[0].name : `${roleLabel} view`}
            </p>
          )}
        </div>
        <SupervisorNotificationsBell userId={userId} />
      </div>

      {hasFilters && owner === 'pending' && (
        // Data-free placeholder, same grid and button row, sized only from `show` (the flags the real controls use).
        // Fields carry the real trigger's TAP_MD floor and the label the real label's line box (nbsp), so heights match.
        <div data-portal-filters="pending" aria-hidden="true" className={barCls}>
          {placeholderCells > 0 && (
          <div className={gridCls}>
            {Array.from({ length: placeholderCells }, (_, i) => (
              <div key={i} data-portal-cell className={fieldCls}>
                <span className="w-20 animate-pulse rounded bg-white/10 text-xs select-none">&nbsp;</span>
                <span className={`h-10 animate-pulse rounded-md bg-white/10 ${TAP_MD}`} />
              </div>
            ))}
          </div>
          )}
          {(show.asTheySee || show.clear) && (
          <div className={buttonsCls}>
            {show.asTheySee && <span data-portal-button className={`h-10 w-44 animate-pulse rounded-md bg-white/10 ${TAP_MD}`} />}
            {show.clear && <span data-portal-button className={`h-10 w-20 animate-pulse rounded-md bg-white/10 ${TAP_MD}`} />}
          </div>
          )}
        </div>
      )}

      {hasFilters && shown && (
      <div data-portal-filters={owner} hidden={covered} inert={covered} className={covered ? undefined : barCls}>
      {!oneSite && (
      <div className={gridCls}>
        {show.client && (
          <div data-portal-field className={fieldCls}>
            <label htmlFor="portal-client" className={labelCls}>Client</label>
            <SearchableSelect
              id="portal-client"
              value={clientId}
              onChange={pickClient}
              options={visibleClients.map((c) => ({ value: c.id, label: c.name }))}
              placeholder="— all clients —"
            />
          </div>
        )}

        <div data-portal-field className={fieldCls}>
          <label htmlFor="portal-detachment" className={labelCls}>Detachment</label>
          {!isAdmin && detachments.length > 1 ? (
            <PortalSitePicker
              id="portal-detachment"
              sites={visibleDetachments}
              detId={detId}
              detName={detachments.find((d) => d.id === detId)?.name}
              dets={dets}
              url={live}
              onPick={pick}
              alignRight={show.client}
            />
          ) : (
            <SearchableSelect
              id="portal-detachment"
              value={detId}
              onChange={(v) => pick({ det: v || null })}
              options={visibleDetachments.map((d) => ({ value: d.id, label: d.name }))}
              placeholder={!detId && selectedCount > 0
                ? `${selectedCount} ${selectedCount === 1 ? 'site' : 'sites'} selected`
                : isAdmin ? '— pick a detachment —' : '— pick one —'}
            />
          )}
        </div>

        {show.supervisor && (
          <div data-portal-field className={fieldCls}>
            <label htmlFor="portal-supervisor" className={labelCls}>Supervisor</label>
            <SearchableSelect
              id="portal-supervisor"
              value={supervisorId}
              onChange={pickSupervisor}
              options={supervisors.map((s) => ({
                value: s.id,
                label: s.fullName,
                hint: `${s.employeeType === 'sa' ? 'SA' : 'Supervisor'} · ${s.detachmentIds.length}`,
              }))}
              placeholder="— all supervisors —"
              highlight={!!officerId}
            />
          </div>
        )}
      </div>
      )}

      {(show.asTheySee || show.clear) && (
      <div className={buttonsCls}>
        {show.asTheySee && (
          <label className={`inline-flex items-center gap-2 text-sm cursor-pointer ${TAP_MD}`}>
            {/* On the navy bar: the switch's own navy "on" track and navy focus ring would not show. */}
            <Switch
              checked={asTheySee}
              onCheckedChange={setAsTheySee}
              className="data-[state=checked]:bg-blue-500 focus-visible:border-white focus-visible:ring-white"
            />
            See it as they do
          </label>
        )}
        {show.clear && (
        <button
          type="button"
          onClick={clear}
          className={`h-10 rounded-md px-4 text-sm font-medium whitespace-nowrap text-white border border-white/30 bg-transparent hover:bg-white/10 ${TAP_MD}`}
        >
          Clear
        </button>
        )}
      </div>
      )}
      </div>
      )}
    </div>
  )
}
