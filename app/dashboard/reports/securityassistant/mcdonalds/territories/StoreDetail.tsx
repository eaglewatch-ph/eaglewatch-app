'use client'

import Link from 'next/link'
import type { ReactNode } from 'react'
import type { TerritoryClientConfig } from '@/lib/sa-territories/clients'
import { storeSaNames, type TerritoryListStore } from '@/lib/sa-territories/store-list'
import { PS_BASIS_LABEL } from '@/lib/sa-territories/stores-csv'
import type { StoreFacts, TerritoryRollup, TerritoryViewer } from '@/lib/sa-territories/types'
import { PhtDate } from '@/components/datetime/PhtDate'
import { AUTH_LABELS } from '@/lib/store-shifts/auth-labels'
import { manhourDeviationHref } from '@/lib/store-shifts/manhour-deviation-href'
import { PHONES_UNAVAILABLE_TEXT } from '@/lib/store-shifts/store-print-text'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { kmValue, LOADING_TEXT, numberText, rollupState, ROLLUP_FAILED_TEXT } from './figures'
import { FACTS_FAILED } from './useRollup'

/** What every store row and its detail need from the page. */
export interface StoreListCtx {
  client: TerritoryClientConfig
  saNames: ReadonlyMap<string, string>
  rollup: TerritoryRollup | null
  /** Last inspection and today's sound-offs; null while loading, undefined when the page sends none. */
  facts: StoreFacts | null | undefined
  viewer: Pick<TerritoryViewer, 'isAdmin' | 'ownEmployeeId'>
  /** Phone width: the Manpower link targets the phone card. */
  isMobile: boolean
  canViewEmployees: boolean
  canViewDetachments: boolean
  noWindow: ReadonlySet<string>
  /** The Manhour Deviation period (the URL's from / to, else the last 30 days). */
  period: { periodStart: string; periodEnd: string }
  openStoreId: string | null
  onToggleStore: (id: string) => void
}

export const profileHref = (employeeId: string) => `/dashboard/admin/human-resources/employees/${employeeId}`

const LINK = cn(TAP_MD, 'inline-flex items-center text-link underline')

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0 break-words">{children}</dd>
    </>
  )
}

function SaNames({ store, ctx }: { store: TerritoryListStore; ctx: StoreListCtx }) {
  if (store.savedSaName) return <>Saved name: {store.savedSaName}</>
  const ids = store.assignee.kind === 'sa' ? [store.assignee.employeeId] : store.assignee.kind === 'needs_review' ? store.saEmployeeIds : []
  const names = storeSaNames(store, ctx.saNames)
  if (names.length === 0) return <>—</>
  return (
    <>
      {names.map((name, i) => (
        <span key={ids[i] ?? name}>
          {i > 0 ? ', ' : ''}
          {ctx.canViewEmployees && ids[i] ? (
            <Link href={profileHref(ids[i])} className={LINK}>
              {name}
            </Link>
          ) : (
            name
          )}
        </span>
      ))}
    </>
  )
}

/**
 * Last inspection and today's sound-offs. An admin gets both for every store; a plain SA only for their own stores (the
 * database shows them only their own inspections, so another store would read as "never"). An unknown is "unavailable",
 * never "none" or 0. A store not in territories gets neither row: the facts are not read for it.
 */
function FactRows({ store, ctx }: { store: TerritoryListStore; ctx: StoreListCtx }) {
  const { facts, viewer } = ctx
  const own = store.assignee.kind === 'sa' && store.assignee.employeeId === viewer.ownEmployeeId
  const answered = facts != null && facts !== FACTS_FAILED
  const covered = answered && facts.storeIds.includes(store.id)
  if (store.assignee.kind === 'not_in_territories') return null
  if (facts === undefined || (!viewer.isAdmin && !(answered ? covered : own))) return null
  const unknown = facts === null ? LOADING_TEXT : 'unavailable'
  const inspection = covered && facts.lastInspection.ok && facts.lastInspection.storeIds.includes(store.id) ? facts.lastInspection : null
  const inspected = inspection?.byStore[store.id]
  return (
    <>
      <Row label={viewer.isAdmin ? 'Last inspection' : 'Your last inspection'}>
        {!inspection ? (
          unknown
        ) : inspected ? (
          <PhtDate instant={inspected} />
        ) : viewer.isAdmin ? (
          'None on record'
        ) : (
          'You have none on record'
        )}
      </Row>
      <Row label="Sound-offs today">
        {!covered || !facts.soundoffsToday.ok ? unknown : (facts.soundoffsToday.byStore[store.id] ?? 'None yet')}
      </Row>
    </>
  )
}

const shiftText = (hours: number | null, window: string | null) => (hours == null ? '—' : window ? `${hours}h ${window}` : `${hours}h`)

/** One store's hours, guards and links. */
export default function StoreDetail({ store, ctx }: { store: TerritoryListStore; ctx: StoreListCtx }) {
  const { client, rollup } = ctx
  const roll = store.roll
  const state = rollupState(rollup)
  const ok = rollup?.ok ? rollup : null
  // Why the store counts as having a problem: the row's chips do not show these, and only an SA's row lists them above.
  const dq = ok ? ok.dq.filter((d) => d.detId === store.id) : []
  const slug = client.key === 'mcdo' ? 'mcdonalds' : 'planet-sports'
  const mhd = (shift?: 'day' | 'night') => manhourDeviationHref(slug, { ...ctx.period, det: store.id, shift })
  const bothShifts = roll !== null && !client.dayOnly && (roll.hasDayPostIdof || roll.dayHours != null) && (roll.hasNightPostIdof || roll.nightHours != null)

  return (
    <div className="space-y-2 bg-muted px-3 py-2 text-sm">
      {dq.length > 0 ? (
        <ul className="space-y-1 text-xs text-warning-fg" data-testid="store-to-fix">
          {dq.map((d, i) => (
            <li key={`${d.kind}-${d.shift}-${i}`}>{d.detail}</li>
          ))}
        </ul>
      ) : null}
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
        {roll ? (
          <>
            <Row label="Guards">
              {roll.slotsFilled} of {roll.slotsTotal} required filled
              {roll.guards.length === 0 ? <span className="block text-muted-foreground">No guards assigned</span> : null}
              {roll.guards.map((g, i) => (
                <span key={i} className="block">
                  {g.name}
                  {g.phone ? (
                    <a href={`tel:${g.phone}`} className={cn(LINK, 'ml-2')}>
                      {g.phone}
                    </a>
                  ) : null}
                </span>
              ))}
              {ok?.phonesUnavailable ? <span className="block text-warning-fg">{PHONES_UNAVAILABLE_TEXT}</span> : null}
            </Row>
            <Row label={client.dayOnly ? 'Hours' : 'Day'}>{shiftText(roll.dayHours, roll.dayWindow)}</Row>
            {client.dayOnly ? null : <Row label="Night">{shiftText(roll.nightHours, roll.nightWindow)}</Row>}
            <Row label={AUTH_LABELS.authorizedToday}>
              {client.dayOnly && !roll.authNightToday ? `${roll.authDayToday} day` : `Day ${roll.authDayToday} · Night ${roll.authNightToday}`}
            </Row>
            <Row label="Relievers">
              {numberText(roll.netRelieverTotal)} needed
              {roll.relieverRatio ? ` · ratio ${roll.relieverRatio}` : ''}
            </Row>
            {client.hasBrandFacet ? (
              <>
                <Row label="Brand">{roll.brand ?? 'Other'}</Row>
                <Row label="Basis">{PS_BASIS_LABEL[roll.basis]}</Row>
              </>
            ) : null}
          </>
        ) : (
          <Row label="Hours and guards">{state === 'loading' ? LOADING_TEXT : state === 'failed' ? ROLLUP_FAILED_TEXT : 'Nothing on record'}</Row>
        )}
        <Row label="SA">
          <SaNames store={store} ctx={ctx} />
        </Row>
        <FactRows store={store} ctx={ctx} />
        {roll && !client.hasBrandFacet ? <Row label="Franchise">{roll.franchiseOwner ?? '—'}</Row> : null}
        <Row label="From SA's home">{store.km === null ? '—' : `${kmValue(store.km)}, straight line`}</Row>
        <Row label="Code">{store.code ?? '—'}</Row>
        <Row label="City">{store.city ?? '—'}</Row>
        <Row label="Area">{store.area ?? 'No region'}</Row>
        <Row label="Store group">
          {!ok ? (state === 'loading' ? LOADING_TEXT : 'unavailable') : ok.storeGroups === null ? 'unavailable' : (ok.storeGroups[store.id] ?? 'No group')}
        </Row>
        {client.showGroupFacet ? <Row label="McDo group">{store.storeRegion ?? '—'}</Row> : null}
      </dl>
      <div className="flex flex-wrap gap-x-4 gap-y-1">
        <Link href={`${client.manpowerHref}#store-${store.id}${ctx.isMobile ? '-m' : ''}`} className={LINK}>
          Open in Manpower
        </Link>
        {ctx.canViewDetachments ? (
          <Link href={`/dashboard/admin/clients/detachments/${store.id}?tab=supervisors`} className={LINK}>
            Past SAs
          </Link>
        ) : null}
        {client.key === 'mcdo' ? (
          <Link href="/dashboard/reports/securityassistant/mcdonalds/stores" className={LINK}>
            ROG Chart
          </Link>
        ) : null}
        <Link href={mhd()} className={LINK}>
          Manhour Deviation
        </Link>
        {bothShifts ? (
          <>
            <Link href={mhd('day')} aria-label="Manhour Deviation, day shift" className={LINK}>
              DS
            </Link>
            <Link href={mhd('night')} aria-label="Manhour Deviation, night shift" className={LINK}>
              NS
            </Link>
          </>
        ) : null}
      </div>
    </div>
  )
}
