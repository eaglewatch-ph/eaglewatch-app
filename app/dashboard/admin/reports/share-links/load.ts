import { createAdminClient } from '@/lib/supabase/admin'
import { createClient } from '@/lib/supabase/server'
import { shareTokenStatus } from '@/lib/sharing/share-token'
import { INSPECTION_KINDS, type InspectionKind } from '@/lib/inspections/share-kinds'
import { selectInChunks } from '@/lib/supabase/chunked-in'
import type { ShareKind, ShareLinkRow } from './config'

const TOKEN_LIMIT = 500

/** UIR share tokens → normalized rows. Ports uir-share-links/page.tsx. */
async function loadUirRows(now: Date): Promise<ShareLinkRow[]> {
  const admin = createAdminClient()
  const { data: toks } = await (admin as any)
    .from('uir_share_tokens')
    .select('token, uir_id, expires_at, revoked_at, last_seen_at, created_at, created_by, guard_uirs(uir_ref, incident_type, risk_category, guard_id, store_id, detachment_id)')
    .order('created_at', { ascending: false })
    .limit(TOKEN_LIMIT)

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const rawTokens = (toks ?? []) as any[]

  const guardIds = Array.from(new Set(rawTokens.map((t) => t.guard_uirs?.guard_id).filter(Boolean)))
  const detIds = Array.from(new Set(rawTokens.map((t) => t.guard_uirs?.detachment_id).filter(Boolean)))
  const storeIds = Array.from(new Set(rawTokens.map((t) => t.guard_uirs?.store_id).filter(Boolean)))
  const creatorIds = Array.from(new Set(rawTokens.map((t) => t.created_by).filter(Boolean)))

  const supabase = await createClient()
  const [guardRes, detRes, storeRes, creatorRes] = await Promise.all([
    guardIds.length ? (supabase as any).from('employees').select('id, full_name').in('id', guardIds) : Promise.resolve({ data: [] }),
    detIds.length ? (supabase as any).from('detachments').select('id, name').in('id', detIds) : Promise.resolve({ data: [] }),
    storeIds.length ? (supabase as any).from('stores').select('id, name').in('id', storeIds) : Promise.resolve({ data: [] }),
    creatorIds.length ? (supabase as any).from('employees').select('user_id, full_name').in('user_id', creatorIds) : Promise.resolve({ data: [] }),
  ])
  const guardName = new Map<string, string>(((guardRes.data ?? []) as any[]).map((r) => [r.id, r.full_name ?? '']))
  const detName = new Map<string, string>(((detRes.data ?? []) as any[]).map((r) => [r.id, r.name ?? '']))
  const storeName = new Map<string, string>(((storeRes.data ?? []) as any[]).map((r) => [r.id, r.name ?? '']))
  const creatorName = new Map<string, string>(((creatorRes.data ?? []) as any[]).filter((r) => r.user_id).map((r) => [r.user_id, r.full_name ?? '']))

  return rawTokens.map((t) => {
    const u = t.guard_uirs ?? {}
    const guard = u.guard_id ? (guardName.get(u.guard_id) ?? null) : null
    return {
      token: t.token,
      status: shareTokenStatus({ expires_at: t.expires_at, revoked_at: t.revoked_at }, now),
      primaryLabel: u.uir_ref ?? null,
      primaryDateIso: null,
      primaryHref: `/dashboard/reports/securityassistant/uir/${t.uir_id}`,
      primarySubtitle: [u.incident_type, guard].filter(Boolean).join(' · ') || null,
      kindLabel: null,
      shape: null,
      location: (u.detachment_id ? detName.get(u.detachment_id) : null) ?? (u.store_id ? storeName.get(u.store_id) : null) ?? null,
      createdBy: t.created_by ? (creatorName.get(t.created_by) ?? null) : null,
      createdAt: t.created_at,
      expiresAt: t.expires_at,
      lastSeenAt: t.last_seen_at,
    }
  })
}

/** CI share tokens → normalized rows. Ports ci-share-links/page.tsx. */
async function loadCiRows(now: Date): Promise<ShareLinkRow[]> {
  const admin = createAdminClient()
  const { data: toks } = await (admin as any)
    .from('ci_share_tokens')
    .select('token, critical_incident_id, expires_at, revoked_at, last_seen_at, created_at, created_by, sa_critical_incidents(incident_ref, incident_type, risk_category, sa_id, store_id, detachment_id)')
    .order('created_at', { ascending: false })
    .limit(TOKEN_LIMIT)

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const rawTokens = (toks ?? []) as any[]

  const saIds = Array.from(new Set(rawTokens.map((t) => t.sa_critical_incidents?.sa_id).filter(Boolean)))
  const detIds = Array.from(new Set(rawTokens.map((t) => t.sa_critical_incidents?.detachment_id).filter(Boolean)))
  const storeIds = Array.from(new Set(rawTokens.map((t) => t.sa_critical_incidents?.store_id).filter(Boolean)))
  const creatorIds = Array.from(new Set(rawTokens.map((t) => t.created_by).filter(Boolean)))

  const supabase = await createClient()
  const [saRes, detRes, storeRes, creatorRes] = await Promise.all([
    saIds.length ? (supabase as any).from('employees').select('id, full_name').in('id', saIds) : Promise.resolve({ data: [] }),
    detIds.length ? (supabase as any).from('detachments').select('id, name').in('id', detIds) : Promise.resolve({ data: [] }),
    storeIds.length ? (supabase as any).from('stores').select('id, name').in('id', storeIds) : Promise.resolve({ data: [] }),
    creatorIds.length ? (supabase as any).from('employees').select('user_id, full_name').in('user_id', creatorIds) : Promise.resolve({ data: [] }),
  ])
  const saName = new Map<string, string>(((saRes.data ?? []) as any[]).map((r) => [r.id, r.full_name ?? '']))
  const detName = new Map<string, string>(((detRes.data ?? []) as any[]).map((r) => [r.id, r.name ?? '']))
  const storeName = new Map<string, string>(((storeRes.data ?? []) as any[]).map((r) => [r.id, r.name ?? '']))
  const creatorName = new Map<string, string>(((creatorRes.data ?? []) as any[]).filter((r) => r.user_id).map((r) => [r.user_id, r.full_name ?? '']))

  return rawTokens.map((t) => {
    const ci = t.sa_critical_incidents ?? {}
    const sa = ci.sa_id ? (saName.get(ci.sa_id) ?? null) : null
    return {
      token: t.token,
      status: shareTokenStatus({ expires_at: t.expires_at, revoked_at: t.revoked_at }, now),
      primaryLabel: ci.incident_ref ?? null,
      primaryDateIso: null,
      primaryHref: `/dashboard/reports/securityassistant/critical-incident/${t.critical_incident_id}`,
      primarySubtitle: [ci.incident_type, sa].filter(Boolean).join(' · ') || null,
      kindLabel: null,
      shape: null,
      location: (ci.detachment_id ? detName.get(ci.detachment_id) : null) ?? (ci.store_id ? storeName.get(ci.store_id) : null) ?? null,
      createdBy: t.created_by ? (creatorName.get(t.created_by) ?? null) : null,
      createdAt: t.created_at,
      expiresAt: t.expires_at,
      lastSeenAt: t.last_seen_at,
    }
  })
}

/** Inspection share tokens → normalized rows. Ports inspection-share-links/page.tsx
 *  (per-kind resolution via selectInChunks; SP kinds embed detachments!store_id,
 *  DET kinds embed detachments!detachment_id — CLAUDE.md invariant #4). */
async function loadInspectionRows(now: Date): Promise<ShareLinkRow[]> {
  const admin = createAdminClient()
  const { data: toks } = await (admin as any)
    .from('inspection_share_tokens')
    .select('token, resource_kind, resource_id, expires_at, revoked_at, last_seen_at, created_at, created_by')
    .order('created_at', { ascending: false })
    .limit(TOKEN_LIMIT)

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const rawTokens = (toks ?? []) as any[]

  // Group resource ids by kind.
  const idsByKind = new Map<InspectionKind, string[]>()
  for (const t of rawTokens) {
    const kind = t.resource_kind as InspectionKind
    if (!kind) continue
    if (!idsByKind.has(kind)) idsByKind.set(kind, [])
    idsByKind.get(kind)!.push(t.resource_id)
  }

  type InspectionDetail = { ref: string | null; submittedAt: string | null; location: string | null; saName: string | null }
  const detailMap = new Map<string, InspectionDetail>()

  const kindEntries = Array.from(idsByKind.entries()) as [InspectionKind, string[]][]
  await Promise.all(
    kindEntries.map(async ([kind, ids]) => {
      const { shape } = INSPECTION_KINDS[kind]
      const uniqueIds = Array.from(new Set(ids))
      const isSpShape = shape === 'sp'
      const detEmbed = isSpShape ? 'detachments!store_id(name)' : 'detachments!detachment_id(name)'
      const select = isSpShape
        ? `id, inspection_ref, submitted_at, ${detEmbed}, security_assistants:employees!sa_id(full_name)`
        : `id, submitted_at, ${detEmbed}, security_assistants:employees!sa_id(full_name)`

      const rows = await selectInChunks(
        uniqueIds,
        (chunk) =>
          (admin as any).from(INSPECTION_KINDS[kind].table).select(select).in('id', chunk) as PromiseLike<{ data: any[] | null }>,
      )
      for (const row of rows) {
        detailMap.set(row.id, {
          ref: isSpShape ? (row.inspection_ref ?? null) : null,
          submittedAt: row.submitted_at ?? null,
          location: row.detachments?.name ?? null,
          saName: row.security_assistants?.full_name ?? null,
        })
      }
    }),
  )

  // Creator names (batch over employees.user_id).
  const creatorIds = Array.from(new Set(rawTokens.map((t: any) => t.created_by).filter(Boolean))) as string[]
  let creatorName = new Map<string, string>()
  if (creatorIds.length > 0) {
    const creatorRows = await selectInChunks(
      creatorIds,
      (chunk) => (admin as any).from('employees').select('user_id, full_name').in('user_id', chunk) as PromiseLike<{ data: any[] | null }>,
    )
    creatorName = new Map<string, string>((creatorRows as any[]).filter((r) => r.user_id).map((r) => [r.user_id, r.full_name ?? '']))
  }

  return rawTokens.map((t: any) => {
    const kind = t.resource_kind as InspectionKind
    const kindMeta = INSPECTION_KINDS[kind] ?? { clientLabel: kind, shape: 'det' as const }
    const detail = detailMap.get(t.resource_id)
    return {
      token: t.token,
      status: shareTokenStatus({ expires_at: t.expires_at, revoked_at: t.revoked_at }, now),
      primaryLabel: detail?.ref ?? null,
      primaryDateIso: detail?.ref ? null : (detail?.submittedAt ?? null),
      primaryHref: null,
      primarySubtitle: detail?.saName ?? null,
      kindLabel: kindMeta.clientLabel,
      shape: kindMeta.shape,
      location: detail?.location ?? null,
      createdBy: t.created_by ? (creatorName.get(t.created_by) ?? null) : null,
      createdAt: t.created_at,
      expiresAt: t.expires_at,
      lastSeenAt: t.last_seen_at,
    }
  })
}

/** Load + filter normalized rows for a kind. `showAll=false` → active only. */
export async function loadShareLinkRows(kind: ShareKind, showAll: boolean): Promise<ShareLinkRow[]> {
  const now = new Date()
  const all =
    kind === 'uir' ? await loadUirRows(now)
    : kind === 'ci' ? await loadCiRows(now)
    : await loadInspectionRows(now)
  return showAll ? all : all.filter((r) => r.status === 'active')
}
