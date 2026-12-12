// app/dashboard/admin/website-leads/page.tsx
// Server component. Fetches inquiries/applications per-status, resolves
// assignee names, and passes plain-data props to WebsiteLeadsClient.

import { cn } from '@/lib/utils'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { createClient } from '@/lib/supabase/server'
import { getAdminAccess, canEditSection } from '@/lib/admin-rbac/access'
import { selectInChunks } from '@/lib/supabase/chunked-in'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import {
  INQUIRY_TAXONOMY,
  APPLICATION_TAXONOMY,
  deriveSource,
  type InquiryRow,
  type ApplicationRow,
  type StatusHistoryEntry,
} from '@/lib/website-leads/types'
import { proposalSentAt } from '@/lib/website-leads/proposal'
import { readClientScaffold } from '@/lib/website-leads/conversion'
import { readSurvey } from '@/lib/website-leads/survey'
import { buildDuplicateMap } from '@/lib/website-leads/dedup'
import {
  tokenizeLeadSearch,
  applyLeadSearch,
  INQUIRY_SEARCH_COLUMNS,
  APPLICATION_SEARCH_COLUMNS,
} from '@/lib/website-leads/search'
import type { InquiryStatus, ApplicationStatus } from '@/lib/website-leads/transitions'
import type { StatusTaxonomyEntry, SectionPayload } from '@/components/admin/queue-page/types'
import { parseSort } from '@/lib/queue-page/sort'
import WebsiteLeadsClient from './WebsiteLeadsClient'
import { getRequestNow } from '@/lib/datetime/request-now'
import { ADMIN_TIER_ROLES } from '@/lib/roles'

export const metadata = { title: 'Website Leads' }


export const dynamic = 'force-dynamic'

const DEFAULT_PER_PAGE = 25

// Mirrors the shell's DEFAULT_PER_PAGE_OPTIONS (PaginationFooter.tsx) — the
// select only ever emits these, and the allowlist keeps a hand-edited URL from
// requesting 10,000 rows per section.
const PER_PAGE_OPTIONS = [5, 10, 25, 50, 100] as const

function parsePerPage(raw: string | undefined): number {
  const n = parseInt(raw ?? '', 10)
  return (PER_PAGE_OPTIONS as readonly number[]).includes(n) ? n : DEFAULT_PER_PAGE
}

function parsePage(raw: string | undefined): number {
  const n = parseInt(raw ?? '1', 10)
  return Number.isFinite(n) && n > 0 ? n : 1
}

// Sortable-column whitelists (sort key === DB column for this page). Anything
// else in ?sort= falls back to the default newest-first order.
const INQUIRY_SORT_COLUMNS = new Set(['created_at', 'company', 'num_guards'])
const APPLICATION_SORT_COLUMNS = new Set(['created_at', 'full_name', 'position'])

// Build a ?-relative href that preserves the given params + overrides.
function buildHref(base: Record<string, string | undefined>, overrides: Record<string, string | undefined>): string {
  const params = new URLSearchParams()
  const merged = { ...base, ...overrides }
  for (const [k, v] of Object.entries(merged)) {
    if (v !== undefined && v !== '') params.set(k, v)
  }
  const qs = params.toString()
  return qs ? `?${qs}` : '?'
}

type SearchParams = Promise<{
  tab?: string
  mine?: string
  [key: string]: string | undefined
}>

export default async function WebsiteLeadsPage({
  searchParams,
}: {
  searchParams: SearchParams
}) {
  const sp = await searchParams
  const tab = sp.tab === 'applications' ? 'applications' : 'inquiries'
  const mine = sp.mine === '1'
  const perPage = parsePerPage(sp.per_page)

  // ── Search (URL-driven, ?q=) ─────────────────────────────────────────────
  // Applied server-side, BEFORE .range(), so the section counts and pagination
  // describe the filtered set rather than the whole table. `q` is kept in its
  // raw form for the round-trip back to the search box; the tokens are what
  // reach PostgREST.
  const rawQ = (sp.q ?? '').trim()
  const searchTokens = tokenizeLeadSearch(rawQ)
  const searchColumns = tab === 'inquiries' ? INQUIRY_SEARCH_COLUMNS : APPLICATION_SEARCH_COLUMNS

  // Anchor "now" once so every aging label renders identically on SSR + hydration.
  const serverNowMs = getRequestNow()

  // ── Sort (URL-driven, ?sort=key:dir) ─────────────────────────────────────
  const sortState = parseSort(sp.sort)
  const sortColumns = tab === 'inquiries' ? INQUIRY_SORT_COLUMNS : APPLICATION_SORT_COLUMNS
  const sort = sortState && sortColumns.has(sortState.key) ? sortState : null

  // ── Current user + admin list ────────────────────────────────────────────
  const access = await getAdminAccess()
  const supabase = await createClient()

  // Assignable admins + the per-tab "new" head-counts (the sidebar badge is
  // the SUM of both tabs, so each tab shows its share to make 2 + 1 = 3 legible).
  // Deliberately NOT search-filtered: the badges render on BOTH tabs while `?q=`
  // only filters the active one, so filtering would make the pair incoherent.
  // They answer "how much new work exists", not "how much matches this search".
  const [{ data: adminProfiles }, inqNewRes, appNewRes] = await Promise.all([
    (supabase as any)
      .from('profiles')
      .select('id, first_name, last_name, full_name, email')
      .overlaps('roles', [...ADMIN_TIER_ROLES]),
    (() => {
      let q = (supabase as any).from('website_inquiries').select('id', { count: 'exact', head: true }).eq('status', 'new')
      if (mine && access?.userId) q = q.eq('assigned_to', access.userId)
      return q
    })(),
    (() => {
      let q = (supabase as any).from('website_applications').select('id', { count: 'exact', head: true }).eq('status', 'new')
      if (mine && access?.userId) q = q.eq('assigned_to', access.userId)
      return q
    })(),
  ])
  const newCounts = {
    inquiries: inqNewRes.error ? 0 : inqNewRes.count ?? 0,
    applications: appNewRes.error ? 0 : appNewRes.count ?? 0,
  }

  // Unfiltered total for the "12 of 431 leads" denominator — only worth a query
  // when a filter is actually narrowing the set (ResultSummary hides the
  // denominator otherwise).
  const filtersActive = searchTokens.length > 0 || mine
  let grandTotal: number | undefined
  if (filtersActive) {
    const { count, error } = await (supabase as any)
      .from(tab === 'inquiries' ? 'website_inquiries' : 'website_applications')
      .select('id', { count: 'exact', head: true })
    grandTotal = error ? undefined : count ?? undefined
  }

  const admins: { id: string; name: string }[] = (adminProfiles ?? []).map(
    (p: { id: string; first_name?: string | null; last_name?: string | null; full_name?: string | null; email?: string | null }) => ({
      id: p.id,
      name:
        p.full_name?.trim() ||
        [p.first_name, p.last_name].filter(Boolean).join(' ').trim() ||
        p.email ||
        'Admin',
    }),
  )

  // Quick lookup for assignee names (admins + any edge-case non-admin assignees).
  const adminNameById = Object.fromEntries(admins.map((a) => [a.id, a.name]))

  // ── Inquiry sections ─────────────────────────────────────────────────────
  let inquirySections: SectionPayload<InquiryRow>[] = []

  if (tab === 'inquiries') {
    const inquiryStatusPages = Object.fromEntries(
      INQUIRY_TAXONOMY.map((t) => [t.id, parsePage(sp[`${t.id}_page`])])
    ) as Record<string, number>

    const inquiryResults = await Promise.all(
      INQUIRY_TAXONOMY.map(async (tax: StatusTaxonomyEntry) => {
        const page = inquiryStatusPages[tax.id] ?? 1
        const from = (page - 1) * perPage
        const to = from + perPage - 1

        let q = (supabase as any)
          .from('website_inquiries')
          .select('id, created_at, status, company, contact_person, email, phone, num_guards, site_details, lang, assigned_to, meta', { count: 'exact' })
          .eq('status', tax.id)
          .order(sort?.key ?? 'created_at', { ascending: sort ? sort.dir === 'asc' : false })
          .order('id', { ascending: true }) // unique tiebreak — .range() pages on a non-unique column otherwise
          .range(from, to)

        if (mine && access?.userId) {
          q = q.eq('assigned_to', access.userId)
        }

        q = applyLeadSearch(q, searchTokens, INQUIRY_SEARCH_COLUMNS)

        const { data, count, error } = await q
        return { tax, data: data ?? [], totalRows: count ?? 0, page, error }
      })
    )

    // Collect distinct assigned_to values not already in adminNameById.
    const unknownAssigneeIds = new Set<string>()
    for (const r of inquiryResults) {
      for (const row of r.data) {
        if (row.assigned_to && !adminNameById[row.assigned_to]) {
          unknownAssigneeIds.add(row.assigned_to)
        }
      }
    }
    if (unknownAssigneeIds.size > 0) {
      const extra = await selectInChunks<{ id: string; first_name: string | null; last_name: string | null; email: string | null }>(
        [...unknownAssigneeIds],
        (chunk) => (supabase as any).from('profiles').select('id, first_name, last_name, email').in('id', chunk),
      )
      for (const p of extra) {
        adminNameById[p.id] =
          [p.first_name, p.last_name].filter(Boolean).join(' ').trim() || p.email || 'Admin'
      }
    }

    // Every filter that narrowed this view must ride on the Prev/Next hrefs, or
    // paging silently drops back to the unfiltered list on page 2.
    const baseParams = {
      tab: 'inquiries',
      ...(mine ? { mine: '1' } : {}),
      ...(sort ? { sort: `${sort.key}:${sort.dir}` } : {}),
      ...(rawQ ? { q: rawQ } : {}),
      ...(perPage !== DEFAULT_PER_PAGE ? { per_page: String(perPage) } : {}),
    }

    inquirySections = inquiryResults.map(({ tax, data, totalRows, page }) => {
      const rows: InquiryRow[] = data.map((raw: any) => {
        const meta = (raw.meta ?? {}) as Record<string, unknown>
        return {
          id: raw.id,
          created_at: raw.created_at,
          status: raw.status as InquiryStatus,
          company: raw.company,
          contact_person: raw.contact_person,
          email: raw.email,
          phone: raw.phone,
          num_guards: raw.num_guards,
          site_details: raw.site_details,
          lang: raw.lang,
          source: deriveSource(meta),
          assigned_to: raw.assigned_to,
          assignee_name: raw.assigned_to ? (adminNameById[raw.assigned_to] ?? null) : null,
          status_history: Array.isArray(meta.status_history)
            ? (meta.status_history as StatusHistoryEntry[])
            : [],
          converted: (() => {
            const raw = (meta as Record<string, unknown>).converted
            if (!raw || typeof raw !== 'object') return null // ignore a stale non-object stamp
            const c = raw as { detachment_id?: string; client_id?: string | null }
            return c.detachment_id ? { detachment_id: c.detachment_id, client_id: c.client_id ?? null } : null
          })(),
          converted_detachment_name: null, // resolved in a batched pass below
          proposal_sent_at: proposalSentAt(meta),
          client_scaffold: (() => {
            const sc = readClientScaffold(meta)
            return sc ? { client_id: sc.client_id, client_name: sc.client_name, matched: sc.matched } : null
          })(),
          survey: (() => {
            const sv = readSurvey(meta)
            return sv ? { date: sv.date, note: sv.note } : null
          })(),
          duplicates: [], // filled by the batched pass below
        }
      })

      const prevHref =
        page > 1
          ? buildHref(baseParams, { [`${tax.id}_page`]: String(page - 1) })
          : null
      const nextHref =
        page * perPage < totalRows
          ? buildHref(baseParams, { [`${tax.id}_page`]: String(page + 1) })
          : null

      return { taxonomy: tax, rows, totalRows, page, perPage, prevHref, nextHref }
    })

    // Resolve the converted-detachment display names in one bounded query.
    {
      const ids = Array.from(
        new Set(
          inquirySections.flatMap((s) => s.rows)
            .map((r) => r.converted?.detachment_id)
            .filter((x): x is string => !!x),
        ),
      )
      if (ids.length > 0) {
        const { data: dets } = await (supabase as any)
          .from('detachments').select('id, name').in('id', ids)
        const nameById = new Map<string, string>((dets ?? []).map((d: any) => [d.id, d.name]))
        for (const s of inquirySections) {
          for (const r of s.rows) {
            if (r.converted?.detachment_id) {
              r.converted_detachment_name = nameById.get(r.converted.detachment_id) ?? null
            }
          }
        }
      }
    }

    // PR6d-5: advisory duplicate indicator. One bounded query of all inquiries'
    // identity fields; attach the cross-references to each displayed row.
    {
      // fetchAllRows pages past the 1000-row cap so the duplicate scan sees
      // every inquiry (was silently truncated at 1000). Advisory feature — on
      // error, skip dup badges rather than failing the whole leads page.
      let list: { id: string; company: string | null; email: string | null; status: string }[] = []
      try {
        list = await fetchAllRows<{ id: string; company: string | null; email: string | null; status: string }>(
          () => (supabase as any)
            .from('website_inquiries')
            .select('id, company, email, status')
            .order('id'))
      } catch (e) {
        console.warn('[website-leads] duplicate-scan failed:', e)
      }
      const dupMap = buildDuplicateMap(list)
      const byId = new Map(list.map((r) => [r.id, r]))
      for (const s of inquirySections) {
        for (const r of s.rows) {
          const otherIds = dupMap.get(r.id) ?? []
          r.duplicates = otherIds
            .map((id) => byId.get(id))
            .filter((x): x is { id: string; company: string | null; email: string | null; status: string } => !!x)
            .map((x) => ({ id: x.id, company: x.company ?? '(no company)', status: x.status }))
        }
      }
    }
  }

  // ── Application sections ─────────────────────────────────────────────────
  let applicationSections: SectionPayload<ApplicationRow>[] = []

  if (tab === 'applications') {
    const appStatusPages = Object.fromEntries(
      APPLICATION_TAXONOMY.map((t) => [t.id, parsePage(sp[`${t.id}_page`])])
    ) as Record<string, number>

    const appResults = await Promise.all(
      APPLICATION_TAXONOMY.map(async (tax: StatusTaxonomyEntry) => {
        const page = appStatusPages[tax.id] ?? 1
        const from = (page - 1) * perPage
        const to = from + perPage - 1

        let q = (supabase as any)
          .from('website_applications')
          .select('id, created_at, status, full_name, mobile, position, license_no, experience, lang, assigned_to, meta', { count: 'exact' })
          .eq('status', tax.id)
          .order(sort?.key ?? 'created_at', { ascending: sort ? sort.dir === 'asc' : false })
          .order('id', { ascending: true }) // unique tiebreak — .range() pages on a non-unique column otherwise
          .range(from, to)

        if (mine && access?.userId) {
          q = q.eq('assigned_to', access.userId)
        }

        q = applyLeadSearch(q, searchTokens, APPLICATION_SEARCH_COLUMNS)

        const { data, count, error } = await q
        return { tax, data: data ?? [], totalRows: count ?? 0, page, error }
      })
    )

    // Collect unknown assignees.
    const unknownAssigneeIds = new Set<string>()
    for (const r of appResults) {
      for (const row of r.data) {
        if (row.assigned_to && !adminNameById[row.assigned_to]) {
          unknownAssigneeIds.add(row.assigned_to)
        }
      }
    }
    if (unknownAssigneeIds.size > 0) {
      const extra = await selectInChunks<{ id: string; first_name: string | null; last_name: string | null; email: string | null }>(
        [...unknownAssigneeIds],
        (chunk) => (supabase as any).from('profiles').select('id, first_name, last_name, email').in('id', chunk),
      )
      for (const p of extra) {
        adminNameById[p.id] =
          [p.first_name, p.last_name].filter(Boolean).join(' ').trim() || p.email || 'Admin'
      }
    }

    // Same as the inquiries branch: filters must survive Prev/Next.
    const baseParams = {
      tab: 'applications',
      ...(mine ? { mine: '1' } : {}),
      ...(sort ? { sort: `${sort.key}:${sort.dir}` } : {}),
      ...(rawQ ? { q: rawQ } : {}),
      ...(perPage !== DEFAULT_PER_PAGE ? { per_page: String(perPage) } : {}),
    }

    applicationSections = appResults.map(({ tax, data, totalRows, page }) => {
      const rows: ApplicationRow[] = data.map((raw: any) => {
        const meta = (raw.meta ?? {}) as Record<string, unknown>
        return {
          id: raw.id,
          created_at: raw.created_at,
          status: raw.status as ApplicationStatus,
          full_name: raw.full_name,
          mobile: raw.mobile,
          position: raw.position,
          license_no: raw.license_no,
          experience: raw.experience,
          lang: raw.lang,
          source: deriveSource(meta),
          assigned_to: raw.assigned_to,
          assignee_name: raw.assigned_to ? (adminNameById[raw.assigned_to] ?? null) : null,
          status_history: Array.isArray(meta.status_history)
            ? (meta.status_history as StatusHistoryEntry[])
            : [],
          hired_employee_id: (meta as { hired_employee_id?: string }).hired_employee_id ?? null,
          hired_employee_name: null, // resolved in a batched pass below
          offer_accepted_at: (meta as { offer_accepted?: { at?: string } }).offer_accepted?.at ?? null,
          documents: Array.isArray((meta as { documents?: unknown }).documents)
            ? ((meta as { documents: { type: string; path: string; name: string; at: string }[] }).documents)
            : [],
        }
      })

      const prevHref =
        page > 1
          ? buildHref(baseParams, { [`${tax.id}_page`]: String(page - 1) })
          : null
      const nextHref =
        page * perPage < totalRows
          ? buildHref(baseParams, { [`${tax.id}_page`]: String(page + 1) })
          : null

      return { taxonomy: tax, rows, totalRows, page, perPage, prevHref, nextHref }
    })

    // Resolve the hired-employee display names in one bounded query.
    {
      const ids = Array.from(
        new Set(
          applicationSections.flatMap((s) => s.rows)
            .map((r) => r.hired_employee_id)
            .filter((x): x is string => !!x),
        ),
      )
      if (ids.length > 0) {
        const { data: emps } = await (supabase as any)
          .from('employees').select('id, full_name').in('id', ids)
        const nameById = new Map<string, string>((emps ?? []).map((e: any) => [e.id, e.full_name]))
        for (const s of applicationSections) {
          for (const r of s.rows) {
            if (r.hired_employee_id) r.hired_employee_name = nameById.get(r.hired_employee_id) ?? null
          }
        }
      }
    }
  }

  // ── SLA: oldest 'new' lead ───────────────────────────────────────────────
  // Dedicated scalar query — the section rows are newest-first and paginated
  // to 25, so `rows[last]` is the 25th-newest, NOT the true oldest new lead.
  // Filters are chained onto ONE builder — the previous shape rebuilt the whole
  // query inside the `mine` branch, which meant every new filter had to be
  // written twice to stay in sync.
  let oldestNewQ = (supabase as any)
    .from(tab === 'inquiries' ? 'website_inquiries' : 'website_applications')
    .select('created_at')
    .eq('status', 'new')

  if (mine && access?.userId) {
    oldestNewQ = oldestNewQ.eq('assigned_to', access.userId)
  }

  // The card sits above the filtered list, so an unfiltered "oldest" would cite
  // a lead the admin can't see in their results.
  oldestNewQ = applyLeadSearch(oldestNewQ, searchTokens, searchColumns)

  const { data: oldestNewRow } = await oldestNewQ
    .order('created_at', { ascending: true })
    .limit(1)
    .maybeSingle()
  const oldestNew = oldestNewRow?.created_at ?? null

  return (
    <div className={cn(WIDE_PAGE, 'py-6 space-y-3')}>
      <WebsiteLeadsClient
        tab={tab}
        mine={mine}
        inquirySections={inquirySections}
        applicationSections={applicationSections}
        oldestNew={oldestNew}
        admins={admins}
        currentUserId={access?.userId ?? null}
        canManage={!!access && (access.isSuperAdmin || access.isDepartmentManager)}
        canEdit={canEditSection(access, 'website-leads')}
        serverNowMs={serverNowMs}
        newCounts={newCounts}
        searchQuery={rawQ}
        grandTotal={grandTotal}
      />
    </div>
  )
}
