'use client'

import { useEffect, useMemo, useState, useTransition } from 'react'
import SearchableSelect from '@/components/SearchableSelect'
import { isValidEmail } from '@/lib/mcdo-stores/validation'
import { buildStoresCsv } from '@/lib/mcdo-stores/csv'
import { todayPHT } from '@/lib/datetime/pht'
import { PhtDate } from '@/components/datetime/PhtDate'
import { updateMcdoStore } from './actions'
import { EDITABLE_FIELDS, EMAIL_FIELDS, type EditableField, type McdoStore } from './types'
import DetachmentPicker from '@/components/pickers/DetachmentPicker'
import { MCDO_CLIENT_ID } from '@/lib/mcdo-stores/constants'
import { useUrlParams } from '@/lib/use-url-params'

type SortKey = 'store_code' | 'store_name' | 'region' | 'pc'
type Sort = { key: SortKey; dir: 'asc' | 'desc' }

const UNKNOWN = '__unknown__'      // Agency filter: stores with NULL agency
const UNASSIGNED = '__unassigned__' // SA filter: stores with no resolved SA
const EAGLEWATCH = 'Eaglewatch'    // our agency — one word; the quick-toggle target

const FIELD_LABELS: Record<EditableField, string> = {
  store_name: 'Store name', region: 'Region', pc: 'PC', agency: 'Agency',
  om_name: 'OM name', om_phone: 'OM phone', om_email: 'OM email',
  oc_name: 'OC name', oc_phone: 'OC phone', oc_email: 'OC email',
  rgm_name: 'RGM name', rgm_contact: 'RGM contact', rgm_email: 'RGM email',
}

function EmailCell({ value }: { value: string | null }) {
  if (!value) return <span className="text-gray-300">—</span>
  if (!isValidEmail(value)) {
    return (
      <span className="inline-flex items-center gap-1 text-red-700" title="Invalid email format">
        <span aria-hidden>⚠</span>
        <span className="font-mono text-xs">{value}</span>
      </span>
    )
  }
  return <a href={`mailto:${value}`} className="text-blue-700 hover:underline">{value}</a>
}

function Phone({ value }: { value: string | null }) {
  if (!value) return <span className="text-gray-300">—</span>
  return <a href={`tel:${value}`} className="text-blue-700 hover:underline">{value}</a>
}

export default function McdoStoresClient({
  rows: initialRows, canEdit, sourceQuarter, lastImport,
}: { rows: McdoStore[]; canEdit: boolean; sourceQuarter: string | null; lastImport: { byName: string; committedAt: string } | null }) {
  const [rows, setRows] = useState<McdoStore[]>(initialRows)
  // `?q=` pre-fills the search box (the Cmd-K palette links a McDonald's site here). Read client-side only —
  // page.tsx never reads it — and never written back, so there is no shallow/navigating write to get wrong.
  // useSearchParams is available during SSR, so the first server and client renders agree.
  const { readParams } = useUrlParams()
  const urlQ = readParams().get('q') ?? ''
  const [q, setQ] = useState(urlQ)
  const [lastUrlQ, setLastUrlQ] = useState(urlQ)
  const [region, setRegion] = useState('')
  const [pc, setPc] = useState('')
  const [agency, setAgency] = useState('')
  const [saFilter, setSaFilter] = useState('')
  // `?status=closed|all` opens the list on closed stores / everything (the Reconcile page links to a closed store this way);
  // anything else is the default, open stores. Initial value only, never written back.
  const urlStatus = readParams().get('status')
  const [status, setStatus] = useState<'active' | 'closed' | 'all'>(urlStatus === 'closed' || urlStatus === 'all' ? urlStatus : 'active')
  const [sort, setSort] = useState<Sort>({ key: 'store_code', dir: 'asc' })
  const [page, setPage] = useState(1)
  // A later same-route navigation (palette: Stores?q=Ayala -> Stores?q=Glorietta) keeps this component mounted, so
  // the initializer above runs once. Follow the URL when ITS q changes (React's "adjust state while rendering"
  // pattern: no effect, and no loop because lastUrlQ catches up in the same pass); typing with an unchanged URL q is
  // left alone.
  if (urlQ !== lastUrlQ) {
    setLastUrlQ(urlQ)
    setQ(urlQ)
    setPage(1)
  }
  const [perPage, setPerPage] = useState(25)
  const [expandedId, setExpandedId] = useState<string | null>(null)

  const regionOpts = useMemo(() => {
    const counts = new Map<string, number>()
    for (const r of rows) if (r.region) counts.set(r.region, (counts.get(r.region) ?? 0) + 1)
    return [{ value: '', label: 'All regions' },
      ...Array.from(counts.keys()).sort().map((v) => ({ value: v, label: v, count: counts.get(v) }))]
  }, [rows])
  const pcOpts = useMemo(() => {
    const counts = new Map<string, number>()
    for (const r of rows) if (r.pc) counts.set(r.pc, (counts.get(r.pc) ?? 0) + 1)
    return [{ value: '', label: 'All PCs' },
      ...Array.from(counts.keys()).sort().map((v) => ({ value: v, label: v, count: counts.get(v) }))]
  }, [rows])
  const agencyOpts = useMemo(() => {
    const counts = new Map<string, number>()
    let unknown = 0
    for (const r of rows) {
      if (r.agency) counts.set(r.agency, (counts.get(r.agency) ?? 0) + 1)
      else unknown++
    }
    const opts: { value: string; label: string; count?: number }[] = [{ value: '', label: 'All agencies' },
      ...Array.from(counts.keys()).sort().map((v) => ({ value: v, label: v, count: counts.get(v) }))]
    if (unknown > 0) opts.push({ value: UNKNOWN, label: 'Unknown', count: unknown })
    return opts
  }, [rows])
  const saOpts = useMemo(() => {
    const counts = new Map<string, number>()
    let unassigned = 0
    for (const r of rows) {
      if (r.sa_name) counts.set(r.sa_name, (counts.get(r.sa_name) ?? 0) + 1)
      else unassigned++
    }
    const opts: { value: string; label: string; count?: number }[] = [{ value: '', label: 'All SAs' },
      ...Array.from(counts.keys()).sort().map((v) => ({ value: v, label: v, count: counts.get(v) }))]
    if (unassigned > 0) opts.push({ value: UNASSIGNED, label: 'Unassigned', count: unassigned })
    return opts
  }, [rows])
  const eaglewatchCount = useMemo(
    () => rows.reduce((n, r) => (r.agency === EAGLEWATCH ? n + 1 : n), 0),
    [rows],
  )

  const filtered = useMemo(() => {
    const needle = q.trim().toLowerCase()
    const out = rows.filter((r) => {
      if (status === 'active' && r.closed_at) return false
      if (status === 'closed' && !r.closed_at) return false
      // 'all' → no status filter
      if (region && r.region !== region) return false
      if (pc && r.pc !== pc) return false
      if (agency) {
        if (agency === UNKNOWN ? r.agency != null : r.agency !== agency) return false
      }
      if (saFilter) {
        if (saFilter === UNASSIGNED ? r.sa_name != null : r.sa_name !== saFilter) return false
      }
      if (needle) {
        const hay = `${r.store_code} ${r.store_name} ${r.rgm_name ?? ''} ${r.pc ?? ''} ${r.agency ?? ''} ${r.sa_name ?? ''} ${r.detachment_name ?? ''}`.toLowerCase()
        if (!hay.includes(needle)) return false
      }
      return true
    })
    out.sort((a, b) => {
      if (sort.key === 'store_code') {
        const an = parseInt(a.store_code, 10), bn = parseInt(b.store_code, 10)
        if (!Number.isNaN(an) && !Number.isNaN(bn) && an !== bn) {
          return sort.dir === 'asc' ? an - bn : bn - an
        }
      }
      const av = (a[sort.key] ?? '').toString().toLowerCase()
      const bv = (b[sort.key] ?? '').toString().toLowerCase()
      if (av < bv) return sort.dir === 'asc' ? -1 : 1
      if (av > bv) return sort.dir === 'asc' ? 1 : -1
      return 0
    })
    return out
  }, [rows, q, region, pc, agency, saFilter, sort, status])

  const total = filtered.length
  const pageCount = Math.max(1, Math.ceil(total / perPage))
  const safePage = Math.min(page, pageCount)
  const pageRows = filtered.slice((safePage - 1) * perPage, safePage * perPage)

  function resetPage<T>(setter: (v: T) => void) {
    return (v: T) => { setter(v); setPage(1) }
  }

  function toggleSort(key: SortKey) {
    setSort((s) => s.key === key
      ? { key, dir: s.dir === 'asc' ? 'desc' : 'asc' }
      : { key, dir: 'asc' })
    setPage(1)
  }

  function downloadCsv() {
    const csv = buildStoresCsv(filtered)
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `mcdo-stores-${todayPHT()}.csv`
    a.click()
    URL.revokeObjectURL(url)
  }

  const sortArrow = (key: SortKey) => sort.key !== key ? '' : sort.dir === 'asc' ? ' ▲' : ' ▼'

  return (
    <div className="px-4 md:px-6 py-4">
      {/* Filters */}
      <div className="flex flex-wrap items-center gap-2 mb-3">
        <input
          value={q}
          onChange={(e) => resetPage(setQ)(e.target.value)}
          placeholder="Search store, code, RGM, PC…"
          className="h-9 w-64 rounded-md border border-gray-300 px-3 text-sm"
          aria-label="Search stores"
        />
        <div className="w-44">
          <SearchableSelect value={region} onChange={resetPage(setRegion)} options={regionOpts}
            ariaLabel="Filter by region" placeholder="All regions" />
        </div>
        <div className="w-44">
          <SearchableSelect value={pc} onChange={resetPage(setPc)} options={pcOpts}
            ariaLabel="Filter by PC" placeholder="All PCs" />
        </div>
        <div className="w-44">
          <SearchableSelect value={agency} onChange={resetPage(setAgency)} options={agencyOpts}
            ariaLabel="Filter by agency" placeholder="All agencies" />
        </div>
        {eaglewatchCount > 0 && (
          <button
            type="button"
            onClick={() => resetPage(setAgency)(agency === EAGLEWATCH ? '' : EAGLEWATCH)}
            aria-pressed={agency === EAGLEWATCH}
            title="Show only stores guarded by Eaglewatch"
            className={`h-9 rounded-md border px-3 text-sm font-medium ${
              agency === EAGLEWATCH
                ? 'border-blue-600 bg-blue-50 text-blue-700'
                : 'border-gray-300 hover:bg-gray-50'
            }`}
          >
            Eaglewatch only
            <span className="ml-1.5 text-xs text-gray-500">{eaglewatchCount}</span>
          </button>
        )}
        <div className="flex rounded-md border border-gray-300 overflow-hidden" aria-label="Filter by status">
          {(['active', 'closed', 'all'] as const).map((s) => (
            <button
              key={s}
              type="button"
              onClick={() => resetPage(setStatus)(s)}
              aria-pressed={status === s}
              className={`h-9 px-3 text-sm font-medium capitalize ${
                status === s
                  ? 'bg-blue-50 text-blue-700 border-blue-600'
                  : 'bg-white text-gray-700 hover:bg-gray-50'
              } ${s !== 'active' ? 'border-l border-gray-300' : ''}`}
            >
              {s === 'active' ? 'Active' : s === 'closed' ? 'Closed' : 'All'}
            </button>
          ))}
        </div>
        <div className="w-44">
          <SearchableSelect value={saFilter} onChange={resetPage(setSaFilter)} options={saOpts}
            ariaLabel="Filter by SA" placeholder="All SAs" />
        </div>
        <button onClick={downloadCsv}
          className="h-9 rounded-md border border-gray-300 px-3 text-sm font-medium hover:bg-gray-50">
          Export CSV
        </button>
        <span className="ml-auto text-sm text-gray-600">
          <span className="font-semibold text-gray-900">{total.toLocaleString('en-PH')}</span>
          {total !== rows.length && <> of {rows.length.toLocaleString('en-PH')}</>} stores
          {sourceQuarter && <span className="ml-3 rounded bg-gray-100 px-2 py-0.5 text-xs text-gray-600">
            Last updated from: {sourceQuarter}</span>}
          {lastImport && <a href="/dashboard/reports/securityassistant/mcdonalds/stores/import" className="ml-2 text-xs text-blue-700 hover:underline">
            imported by {lastImport.byName} on <PhtDate instant={lastImport.committedAt} /> →</a>}
        </span>
      </div>

      {/* Table */}
      <div className="overflow-x-auto rounded-lg border border-gray-200">
        <table className="min-w-full text-sm">
          <thead className="bg-gray-50 text-left text-xs font-medium uppercase text-gray-500">
            <tr>
              <th className="w-8 px-2 py-2" />
              <th className="cursor-pointer px-3 py-2" onClick={() => toggleSort('store_code')}>Code{sortArrow('store_code')}</th>
              <th className="cursor-pointer px-3 py-2" onClick={() => toggleSort('store_name')}>Store{sortArrow('store_name')}</th>
              <th className="cursor-pointer px-3 py-2" onClick={() => toggleSort('region')}>Region{sortArrow('region')}</th>
              <th className="cursor-pointer px-3 py-2" onClick={() => toggleSort('pc')}>PC{sortArrow('pc')}</th>
              <th className="px-3 py-2">Agency</th>
              <th className="px-3 py-2">RGM</th>
              <th className="px-3 py-2">RGM contact</th>
              <th className="px-3 py-2">RGM email</th>
              <th className="px-3 py-2">SA</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100">
            {pageRows.length === 0 && (
              <tr><td colSpan={10} className="px-3 py-8 text-center text-gray-500">No stores match your filters.</td></tr>
            )}
            {pageRows.map((r) => (
              <StoreRow key={r.id} store={r} canEdit={canEdit}
                expanded={expandedId === r.id}
                onToggle={() => setExpandedId((id) => id === r.id ? null : r.id)}
                onSaved={(updated) => setRows((all) => all.map((x) => x.id === updated.id ? updated : x))}
              />
            ))}
          </tbody>
        </table>
      </div>

      {/* Pagination */}
      <div className="mt-3 flex items-center justify-between text-sm text-gray-600">
        <div className="flex items-center gap-2">
          <span>Rows per page</span>
          <select value={perPage} onChange={(e) => resetPage(setPerPage)(Number(e.target.value))}
            className="h-8 rounded-md border border-gray-300 px-2">
            {[10, 25, 50, 100].map((n) => <option key={n} value={n}>{n}</option>)}
          </select>
        </div>
        <div className="flex items-center gap-3">
          <span>Page {safePage} of {pageCount}</span>
          <button disabled={safePage <= 1} onClick={() => setPage(safePage - 1)}
            className="h-8 rounded-md border border-gray-300 px-3 disabled:opacity-40">Prev</button>
          <button disabled={safePage >= pageCount} onClick={() => setPage(safePage + 1)}
            className="h-8 rounded-md border border-gray-300 px-3 disabled:opacity-40">Next</button>
        </div>
      </div>
    </div>
  )
}

function StoreRow({ store, canEdit, expanded, onToggle, onSaved }: {
  store: McdoStore; canEdit: boolean; expanded: boolean
  onToggle: () => void; onSaved: (s: McdoStore) => void
}) {
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState<Record<EditableField, string>>(() => emptyDraft(store))
  const [error, setError] = useState<string | null>(null)
  const [linkId, setLinkId] = useState<string | null>(store.detachment_id)
  // The post the editor saw when the edit started: sent with a link change so a save made after someone else changed the link is refused (#2895).
  const [seenDetId, setSeenDetId] = useState<string | null>(store.detachment_id)
  const [pending, startTransition] = useTransition()

  // Reset transient edit state when the row collapses, so re-expanding never
  // drops the user back into a dirty edit form (mirrors PhotoLightbox/CoguardsModal).
  useEffect(() => {
    if (!expanded) { setEditing(false); setError(null) }
  }, [expanded])

  function startEdit() {
    setDraft(emptyDraft(store))
    setLinkId(store.detachment_id)
    setSeenDetId(store.detachment_id)
    setError(null)
    setEditing(true)
  }

  function save() {
    setError(null)
    // Only send changed text fields, trimmed to match what the server persists.
    const patch: Partial<Record<EditableField, string>> = {}
    for (const f of EDITABLE_FIELDS) {
      const trimmed = draft[f].trim()
      if (trimmed !== (store[f] ?? '')) patch[f] = trimmed
    }
    // undefined = unchanged · null = unlink · uuid = link
    const detachmentId: string | null | undefined =
      linkId !== seenDetId ? linkId : undefined

    if (Object.keys(patch).length === 0 && detachmentId === undefined) { setEditing(false); return }

    // Client-side email pre-check (server re-validates). Empty clears the field.
    for (const f of EMAIL_FIELDS) {
      if (patch[f] && !isValidEmail(patch[f]!)) {
        setError(`Invalid ${FIELD_LABELS[f]}.`); return
      }
    }
    startTransition(async () => {
      const res = await updateMcdoStore({ id: store.id, patch, detachmentId, ...(detachmentId !== undefined ? { expectedDetachmentId: seenDetId } : {}) })
      if ('error' in res) { setError(res.error); return }
      // Apply '' → null normalization for text fields, then let the server's
      // recomputed derived data (agency/detachment/SA) win.
      const applied: Partial<McdoStore> = {}
      for (const f of EDITABLE_FIELDS) {
        if (!(f in patch)) continue
        if (f === 'store_name') applied.store_name = patch.store_name || store.store_name
        else applied[f] = patch[f] === '' ? null : patch[f]!
      }
      onSaved({ ...store, ...applied, ...res.data, manually_edited: true, edited_at: new Date().toISOString() })
      setEditing(false)
    })
  }

  return (
    <>
      <tr className={`hover:bg-gray-50 ${store.closed_at ? 'opacity-60' : ''}`}>
        <td className="px-2 py-2 align-top">
          <button onClick={onToggle} aria-label={expanded ? 'Collapse' : 'Expand'}
            className="text-gray-400 hover:text-gray-700">{expanded ? '▾' : '▸'}</button>
        </td>
        <td className={`px-3 py-2 font-mono ${store.closed_at ? 'text-gray-400' : ''}`}>{store.store_code}</td>
        <td className={`px-3 py-2 font-medium ${store.closed_at ? 'text-gray-400' : 'text-gray-900'}`}>
          {store.store_name}
          {store.closed_at && (
            <span className="ml-2 rounded bg-gray-200 px-1.5 py-0.5 text-[10px] font-medium text-gray-600"
              title={`Closed ${new Date(store.closed_at).toLocaleDateString('en-PH', { timeZone: 'Asia/Manila' })}`}>Closed</span>
          )}
          {store.manually_edited && (
            <span className="ml-2 rounded bg-amber-50 px-1.5 py-0.5 text-[10px] font-medium text-amber-700"
              title={store.edited_at
                ? `Edited ${new Date(store.edited_at).toLocaleDateString('en-PH', { timeZone: 'Asia/Manila' })}`
                : 'Manually edited'}>edited</span>
          )}
          {!store.detachment_id && !store.closed_at && (
            <span className="ml-2 rounded bg-gray-100 px-1.5 py-0.5 text-[10px] font-medium text-gray-500"
              title="No detachment linked yet — reconcile to link">unlinked</span>
          )}
        </td>
        <td className="px-3 py-2">{store.region ?? '—'}</td>
        <td className="px-3 py-2">{store.pc ?? '—'}</td>
        <td className="px-3 py-2">
          {store.agency
            ? <span className="text-gray-900">{store.agency}</span>
            : <span className="text-gray-400">Unknown</span>}
        </td>
        <td className="px-3 py-2">{store.rgm_name ?? '—'}</td>
        <td className="px-3 py-2"><Phone value={store.rgm_contact} /></td>
        <td className="px-3 py-2"><EmailCell value={store.rgm_email} /></td>
        <td className="px-3 py-2">
          {store.sa_name
            ? <span className="text-gray-900">{store.sa_name}</span>
            : <span className="text-gray-400">Unassigned</span>}
        </td>
      </tr>
      {expanded && (
        <tr className="bg-gray-50/60">
          <td />
          <td colSpan={9} className="px-3 py-4">
            {!editing ? (
              <div className="space-y-3">
                <div className="grid grid-cols-1 gap-x-8 gap-y-2 md:grid-cols-2">
                  <DetailBlock title="Operations Manager (OM)"
                    name={store.om_name} phone={store.om_phone} email={store.om_email} />
                  <DetailBlock title="Operations Consultant (OC)"
                    name={store.oc_name} phone={store.oc_phone} email={store.oc_email} />
                </div>
                {canEdit && (
                  <button onClick={startEdit}
                    className="rounded-md border border-gray-300 px-3 py-1.5 text-sm font-medium hover:bg-white">
                    Edit store
                  </button>
                )}
              </div>
            ) : (
              <div className="space-y-3">
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                  {EDITABLE_FIELDS.map((f) => (
                    <label key={f} className="block text-xs font-medium text-gray-600">
                      {FIELD_LABELS[f]}
                      <input value={draft[f]} onChange={(e) => setDraft((d) => ({ ...d, [f]: e.target.value }))}
                        className="mt-1 h-9 w-full rounded-md border border-gray-300 px-2 text-sm text-gray-900" />
                    </label>
                  ))}
                </div>
                <div className="max-w-md">
                  <label className="block text-xs font-medium text-gray-600">Linked detachment</label>
                  <div className="mt-1">
                    <DetachmentPicker
                      name={`mcdo-link-${store.id}`}
                      defaultValue={store.detachment_id ?? ''}
                      defaultLabel={store.detachment_name ?? ''}
                      placeholder="Search McDonald&rsquo;s detachment…"
                      searchOpts={{ clientId: MCDO_CLIENT_ID }}
                      onChange={(d) => setLinkId(d?.id ?? null)}
                    />
                  </div>
                  <p className="mt-1 text-[11px] text-gray-500">
                    Linking sets Agency to &ldquo;Eaglewatch&rdquo; and shows the detachment&rsquo;s Security Assistant.
                  </p>
                </div>
                <p className="text-xs text-gray-500">Store code {store.store_code} is the identity key and can&apos;t be changed here.</p>
                {error && <p className="text-sm text-red-700">{error}</p>}
                <div className="flex gap-2">
                  <button onClick={save} disabled={pending}
                    className="rounded-md bg-blue-600 px-4 py-1.5 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-50">
                    {pending ? 'Saving…' : 'Save'}
                  </button>
                  <button onClick={() => setEditing(false)} disabled={pending}
                    className="rounded-md border border-gray-300 px-4 py-1.5 text-sm font-medium hover:bg-white">
                    Cancel
                  </button>
                </div>
              </div>
            )}
          </td>
        </tr>
      )}
    </>
  )
}

function emptyDraft(store: McdoStore): Record<EditableField, string> {
  return Object.fromEntries(EDITABLE_FIELDS.map((f) => [f, store[f] ?? ''])) as Record<EditableField, string>
}

function DetailBlock({ title, name, phone, email }: {
  title: string; name: string | null; phone: string | null; email: string | null
}) {
  return (
    <div>
      <p className="text-xs font-semibold uppercase tracking-wide text-gray-400">{title}</p>
      <p className="mt-1 text-sm text-gray-900">{name ?? '—'}</p>
      <p className="text-sm"><Phone value={phone} /></p>
      <p className="text-sm"><EmailCell value={email} /></p>
    </div>
  )
}
