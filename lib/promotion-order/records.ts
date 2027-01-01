// Saved orders, read with the session's client (the database's own read rules apply). Every read is whole and a failed one throws.
import 'server-only'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { profileName } from '@/lib/profiles/profile-names'
import { selectAllInChunks, selectInChunksStrict } from '@/lib/supabase/chunked-in'
import { canonicalAmount } from './amount'
import { newestOrder, type StatusOrder } from './status'
import type { OrderFile, OrderHeader, OrderState, SavedOrder } from './types'

/* eslint-disable @typescript-eslint/no-explicit-any -- Supabase client boundary and untyped rows */
type Db = any

export interface OrderWaiver { detachmentId: string; orderId: string; fingerprint: string; reason: string; createdAt: string }

const ORDER_COLUMNS = 'id, kind, order_number, order_date, state, signed_at, header, layout_version, changes, allowance_before, allowance_after, '
  + 'people_listed, paper_fully_signed, made_on, request_key, batch_no, created_by, created_at, cancelled_by, cancelled_at, cancel_reason, version, '
  + 'promotion_order_sites!order_id(site_no, detachment_id, detachment_name, location, promotion_order_lines!site_id(id, print_no, employee_id, '
  + 'name_printed, position, shift, label_printed, supervisor_since, position_since, client_amount, agency_amount, amount_printed, amount_source)), '
  + 'promotion_order_signatures!order_id(slot_no, role_label, name_printed, title_printed, signed_on)'

const amount = (v: number | string | null) => canonicalAmount(v === null ? null : String(v))

/** A database row (with its embedded sites, lines and signature lines) as the app holds an order. */
export function toSavedOrder(r: any, names: ReadonlyMap<string, string> = new Map()): SavedOrder {
  return {
    id: r.id,
    kind: r.kind,
    number: r.order_number,
    orderDate: r.order_date,
    state: r.state,
    signedAt: r.signed_at,
    layoutVersion: r.layout_version,
    header: r.header as OrderHeader | null,
    madeOn: r.made_on,
    createdAt: r.created_at,
    createdByName: names.get(r.created_by) ?? null,
    cancelledAt: r.cancelled_at,
    cancelledByName: names.get(r.cancelled_by) ?? null,
    cancelReason: r.cancel_reason,
    peopleListed: r.people_listed,
    paperFullySigned: r.paper_fully_signed,
    version: r.version,
    requestKey: r.request_key,
    batchNo: r.batch_no,
    sites: [...r.promotion_order_sites].sort((a: any, b: any) => a.site_no - b.site_no).map((s: any) => ({
      detachmentId: s.detachment_id,
      name: s.detachment_name,
      location: s.location,
      lines: [...s.promotion_order_lines].sort((a: any, b: any) => a.print_no - b.print_no).map((l: any) => ({
        printNo: l.print_no,
        employeeId: l.employee_id,
        name: l.name_printed,
        position: l.position,
        shift: l.shift,
        label: l.label_printed,
        supervisorSince: l.supervisor_since,
        positionSince: l.position_since,
        client: amount(l.client_amount),
        agency: amount(l.agency_amount),
        amount: l.amount_printed,
        source: l.amount_source,
      })),
    })),
    signatures: [...r.promotion_order_signatures].sort((a: any, b: any) => a.slot_no - b.slot_no).map((g: any) => ({
      slotNo: g.slot_no, roleLabel: g.role_label, name: g.name_printed, title: g.title_printed, signedOn: g.signed_on,
    })),
    changes: r.changes,
    allowanceBefore: r.allowance_before,
    allowanceAfter: r.allowance_after,
  }
}

/** A saved order as the status of a site reads it. */
export const statusOrderOf = (o: SavedOrder): StatusOrder => ({
  id: o.id, number: o.number, kind: o.kind, orderDate: o.orderDate, state: o.state, createdAt: o.createdAt, madeOn: o.madeOn,
  peopleListed: o.peopleListed, signedCount: o.signatures.filter((g) => g.signedOn).length, signatureCount: o.signatures.length,
})

async function accountNames(supabase: Db, ids: (string | null | undefined)[]): Promise<Map<string, string>> {
  const unique = [...new Set(ids.filter((v): v is string => !!v))]
  const rows = await selectInChunksStrict<{ id: string; full_name: string | null; first_name: string | null; last_name: string | null }>(
    unique, (chunk) => supabase.from('profiles').select('id, full_name, first_name, last_name').in('id', chunk))
  return new Map(rows.map((u) => [u.id, profileName(u) ?? `(account ${u.id.slice(0, 8)})`]))
}

async function named(supabase: Db, rows: any[]): Promise<SavedOrder[]> {
  const names = await accountNames(supabase, rows.flatMap((r) => [r.created_by, r.cancelled_by]))
  return rows.map((r) => toSavedOrder(r, names))
}

/** In the order of `ids`. */
async function ordersByIds(supabase: Db, ids: string[]): Promise<SavedOrder[]> {
  const unique = [...new Set(ids)]
  const rows = await selectAllInChunks<any>(unique, (chunk) => supabase.from('promotion_orders').select(ORDER_COLUMNS).in('id', chunk))
  rows.sort((a, b) => unique.indexOf(a.id) - unique.indexOf(b.id))
  return named(supabase, rows)
}

/** Every order, cancelled ones too, that names one of these detachments, and their "no new order needed" records. */
export async function loadSiteOrders(supabase: Db, siteIds: string[]): Promise<{ orders: SavedOrder[]; waivers: OrderWaiver[] }> {
  const ids = [...new Set(siteIds)]
  const [sites, waivers] = await Promise.all([
    selectAllInChunks<{ order_id: string }>(ids, (chunk) =>
      supabase.from('promotion_order_sites').select('id, order_id').in('detachment_id', chunk)),
    selectAllInChunks<any>(ids, (chunk) => supabase.from('promotion_order_waivers')
      .select('id, detachment_id, order_id, fingerprint, reason, created_at').in('detachment_id', chunk)),
  ])
  return {
    orders: await ordersByIds(supabase, sites.map((s) => s.order_id)),
    waivers: waivers.map((w) => ({
      detachmentId: w.detachment_id, orderId: w.order_id, fingerprint: w.fingerprint, reason: w.reason, createdAt: w.created_at,
    })),
  }
}

export async function loadOrder(supabase: Db, id: string): Promise<SavedOrder | null> {
  return (await ordersByIds(supabase, [id]))[0] ?? null
}

/** The orders one save made, in the order of the pack. `requestKey` names the save. */
export async function loadBatch(supabase: Db, requestKey: string): Promise<SavedOrder[]> {
  const rows = await fetchAllRows<any>(() =>
    supabase.from('promotion_orders').select(ORDER_COLUMNS).eq('request_key', requestKey).order('batch_no'))
  return named(supabase, rows)
}

/** The files linked to one order, in page order. */
export async function loadOrderFiles(supabase: Db, id: string): Promise<OrderFile[]> {
  const links = await fetchAllRows<any>(() => supabase.from('promotion_order_file_links')
    .select('id, file_id, page_no, readable, reason, linked_at, promotion_order_files!file_id(mime, bytes, uploaded_at, uploaded_by)')
    .eq('order_id', id))
  links.sort((a, b) => (a.page_no ?? 1e9) - (b.page_no ?? 1e9) || String(a.linked_at).localeCompare(b.linked_at))
  const [others, names] = await Promise.all([
    selectAllInChunks<any>([...new Set(links.map((l) => l.file_id as string))], (chunk) => supabase.from('promotion_order_file_links')
      .select('id, file_id, order_id, promotion_orders!order_id(order_number)').in('file_id', chunk)),
    accountNames(supabase, links.map((l) => l.promotion_order_files.uploaded_by)),
  ])
  return links.map((l): OrderFile => ({
    fileId: l.file_id,
    pageNo: l.page_no,
    mime: l.promotion_order_files.mime,
    bytes: Number(l.promotion_order_files.bytes),
    readable: l.readable,
    reason: l.reason,
    uploadedAt: l.promotion_order_files.uploaded_at,
    uploadedByName: names.get(l.promotion_order_files.uploaded_by) ?? null,
    alsoOn: others.filter((o) => o.file_id === l.file_id && o.order_id !== id)
      .map((o) => o.promotion_orders?.order_number ?? 'Paper order').sort(),
  }))
}

export interface OrdersPageQuery {
  status?: OrderState | null
  /** Part of an order number or of a site name on the order. */
  search?: string | null
  clientId?: string | null
  /** Order date, inclusive. */
  from?: string | null
  to?: string | null
  /** 1 = the first page. */
  page: number
  pageSize: number
}

/** All orders, newest order date first. `total` counts every match. */
export async function loadOrdersPage(supabase: Db, query: OrdersPageQuery): Promise<{ orders: SavedOrder[]; total: number }> {
  const { status, search, clientId, from, to, page, pageSize } = query
  const columns = 'id, order_number, order_date, created_at, promotion_order_sites!order_id(detachment_id, detachment_name)'
  const [light, clientSites] = await Promise.all([
    fetchAllRows<any>(() => {
      let q = supabase.from('promotion_orders').select(columns)
      if (status) q = q.eq('state', status)
      if (from) q = q.gte('order_date', from)
      if (to) q = q.lte('order_date', to)
      return q.order('order_date', { ascending: false }).order('created_at', { ascending: false })
    }),
    clientId
      ? fetchAllRows<{ id: string }>(() => supabase.from('detachments').select('id').eq('client_id', clientId))
      : Promise.resolve(null),
  ])
  const ofClient = clientSites && new Set(clientSites.map((d) => d.id))
  const needle = search?.trim().toLowerCase() ?? ''
  const matches = light.filter((o) =>
    (!ofClient || o.promotion_order_sites.some((s: any) => ofClient.has(s.detachment_id)))
    && (!needle || [o.order_number, ...o.promotion_order_sites.map((s: any) => s.detachment_name)]
      .some((text: string | null) => text?.toLowerCase().includes(needle))))
  const start = (Math.max(1, page) - 1) * pageSize
  return { orders: await ordersByIds(supabase, matches.slice(start, start + pageSize).map((o) => o.id)), total: matches.length }
}

const newestFirst = (a: SavedOrder, b: SavedOrder) =>
  b.orderDate.localeCompare(a.orderDate) || b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id)

/** Every order with a line for this employee, newest first; each holds all its sites and lines. */
export async function loadEmployeeOrders(supabase: Db, employeeId: string): Promise<SavedOrder[]> {
  const lines = await fetchAllRows<any>(() => supabase.from('promotion_order_lines')
    .select('id, promotion_order_sites!site_id(order_id)').eq('employee_id', employeeId))
  return (await ordersByIds(supabase, lines.map((l) => l.promotion_order_sites.order_id))).sort(newestFirst)
}

/** The newest order of a site that has a sheet to print: made in the app and not cancelled. */
export async function newestPrintableOrder(supabase: Db, siteId: string): Promise<SavedOrder | null> {
  const { orders } = await loadSiteOrders(supabase, [siteId])
  const printable = newestOrder(orders.filter((o) => o.kind === 'app').map((o) => ({ ...statusOrderOf(o), order: o })))
  return printable?.order ?? null
}
