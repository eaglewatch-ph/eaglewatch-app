import { describe, it, expect } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { loadDetachmentRemediation, REMEDIATION_ACTIVE_COLS } from './remediation-loader'
import { missingFieldsFor, hasDataGap } from './remediation'

/**
 * A PostgREST stand-in that honours `.range()` the way the server does —
 * including the 1,000-row ceiling — so a reader that forgets to page loses the
 * tail here exactly as it would in production. `.in` / `.eq` / `.is` filter;
 * `.select` records the column list, and only those columns come back.
 */
type Row = Record<string, unknown>
function fakeSupabase(tables: Record<string, Row[]>, failing: string[] = []) {
  const selects: Record<string, string> = {}
  const from = (table: string) => {
    let rows = [...(tables[table] ?? [])]
    const q: any = {
      select: (cols: string) => { selects[table] = cols; return q },
      in: (col: string, vals: unknown[]) => { rows = rows.filter((r) => vals.includes(r[col])); return q },
      eq: (col: string, val: unknown) => { rows = rows.filter((r) => r[col] === val); return q },
      is: (col: string, val: unknown) => { rows = rows.filter((r) => (r[col] ?? null) === val); return q },
      order: () => q,
      // Filters see every column; the RESPONSE carries only the selected ones —
      // so a column missing from the select list is missing from the row.
      range: async (lo: number, hi: number) => {
        if (failing.includes(table)) return { data: null, error: { message: `${table} unavailable` } }
        const cols = selects[table].split(',').map((c) => c.trim())
        const page = rows.slice(lo, Math.min(hi, lo + 999) + 1)
        return { data: page.map((r) => Object.fromEntries(cols.map((c) => [c, r[c]]))), error: null }
      },
    }
    return q
  }
  return { client: { from } as unknown as SupabaseClient, selects }
}

const complete = {
  status: 'operational', client_id: 'c1', client_email_recipients: ['ops@client.ph'],
  contact_number: '0917', email: 'site@x.ph', primary_contact: 'Ana', start_date: '2025-01-01',
  end_date: null, address_1: '1 Main', latitude: 14.5, longitude: 121.0,
  dtr_filing_start_date: '2025-01-02', dtr_filing_start_source: 'confirmed',
}
const site = (id: string, over: Row = {}) => ({ id, name: `Site ${id}`, ...complete, ...over })
const clients = [{ id: 'c1', name: 'Client One', client_email_recipients: null }]

describe('loadDetachmentRemediation', () => {
  it('pages idof_entries past 1,000 rows — a site whose IDOF is on page 2 is not "missing IDOF"', async () => {
    const filler = Array.from({ length: 1200 }, (_, i) => ({ id: `i${i}`, detachment_id: `other-${i}` }))
    const { client } = fakeSupabase({
      detachments: [site('late')],
      clients,
      idof_entries: [...filler, { id: 'i-late', detachment_id: 'late' }],
    })
    const { activeRows } = await loadDetachmentRemediation(client)
    expect(activeRows[0].hasIdof).toBe(true)
    expect(missingFieldsFor(activeRows[0])).toEqual([])
  })

  it('pages detachments past 1,000 rows', async () => {
    const dets = Array.from({ length: 1100 }, (_, i) => site(`d${i}`))
    const { client } = fakeSupabase({ detachments: dets, clients, idof_entries: [] })
    const { activeRows } = await loadDetachmentRemediation(client)
    expect(new Set(activeRows.map((r) => r.id)).size).toBe(1100)
  })

  it('selects the attendance-filing columns, so a confirmed site is not flagged', async () => {
    // The export and the digest used to omit these two columns, which read
    // "Attendance filing start" as missing for every active site.
    const { client, selects } = fakeSupabase({
      detachments: [site('ok')], clients, idof_entries: [{ id: 'i1', detachment_id: 'ok' }],
    })
    const { activeRows } = await loadDetachmentRemediation(client)
    expect(selects.detachments).toBe(REMEDIATION_ACTIVE_COLS)
    expect(REMEDIATION_ACTIVE_COLS).toContain('dtr_filing_start_source')
    expect(activeRows[0].dtr_filing_start_source).toBe('confirmed')
    expect(missingFieldsFor(activeRows[0]).map((f) => f.key)).toEqual([])
  })

  it('applies client-level CI recipients, so an inheriting site has no data gap', async () => {
    // The digest never read clients, so it counted these sites as gaps.
    const { client } = fakeSupabase({
      detachments: [site('inherits', { client_email_recipients: [] })],
      clients: [{ id: 'c1', name: 'Client One', client_email_recipients: ['hq@client.ph'] }],
      idof_entries: [{ id: 'i1', detachment_id: 'inherits' }],
    })
    const { activeRows } = await loadDetachmentRemediation(client)
    expect(activeRows[0].client_default_recipients).toEqual(['hq@client.ph'])
    expect(hasDataGap(activeRows[0])).toBe(false)
  })

  // Catches: the page and the CSV show every site as missing its contact fields (or fail) because they were read on the screen's
  // own client, which has no grant on them, and not on `contactsDb`.
  it('reads the site and company contact fields on contactsDb only', async () => {
    const login = fakeSupabase({ idof_entries: [{ id: 'i1', detachment_id: 'a' }] }, ['detachments', 'clients'])
    const server = fakeSupabase({
      detachments: [site('a', { client_email_recipients: [] })],
      clients: [{ id: 'c1', name: 'Client One', client_email_recipients: ['hq@client.ph'] }],
    })
    const { activeRows } = await loadDetachmentRemediation(login.client, { contactsDb: server.client })
    expect(activeRows[0]).toMatchObject({
      contact_number: '0917', email: 'site@x.ph', primary_contact: 'Ana', client_default_recipients: ['hq@client.ph'],
    })
  })

  it('loads terminated sites only when asked, and returns client names', async () => {
    const tables = {
      detachments: [site('a'), site('t', { status: 'terminated', end_date: null })],
      clients, idof_entries: [],
    }
    const without = await loadDetachmentRemediation(fakeSupabase(tables).client)
    expect(without.terminatedRows).toEqual([])
    const withT = await loadDetachmentRemediation(fakeSupabase(tables).client, { includeTerminated: true })
    expect(withT.terminatedRows.map((r) => r.id)).toEqual(['t'])
    expect(missingFieldsFor(withT.terminatedRows[0]).map((f) => f.key)).toEqual(['end_date'])
    expect(withT.clientNames).toEqual({ c1: 'Client One' })
  })

  it.each(['detachments', 'idof_entries', 'clients'])('throws when %s cannot be read', async (table) => {
    const { client } = fakeSupabase({ detachments: [site('a')], clients, idof_entries: [] }, [table])
    await expect(loadDetachmentRemediation(client)).rejects.toMatchObject({ message: `${table} unavailable` })
  })

  it('tolerates a failed incident read — display meta only', async () => {
    const { client } = fakeSupabase(
      { detachments: [site('a')], clients, idof_entries: [{ id: 'i1', detachment_id: 'a' }] },
      ['sa_critical_incidents'],
    )
    const { activeRows } = await loadDetachmentRemediation(client)
    expect(activeRows[0].incidentCount).toBe(0)
  })

  it('aggregates incident meta per site', async () => {
    const { client } = fakeSupabase({
      detachments: [site('a')], clients, idof_entries: [],
      sa_critical_incidents: [
        { id: 'x1', detachment_id: 'a', incident_date: '2026-09-01', last_emailed_at: null, last_email_error: null },
        { id: 'x2', detachment_id: 'a', incident_date: '2026-09-03', last_emailed_at: null, last_email_error: null },
      ],
    })
    const { activeRows } = await loadDetachmentRemediation(client)
    expect(activeRows[0].incidentCount).toBe(2)
    expect(activeRows[0].lastIncidentDate).toBe('2026-09-03')
  })
})
