import { describe, it, expect } from 'vitest'
import {
  buildCoverage, filterClientRows, filterSiteRows,
  type CoverageClientInput, type CoverageSiteInput, type CoverageIncidentInput,
} from './ci-coverage'

const clients: CoverageClientInput[] = [
  { id: 'c1', name: 'McDonalds', client_email_recipients: [], client_email_cc: [], client_email_bcc: [] },
  { id: 'c2', name: 'Abiva', client_email_recipients: ['ops@abiva.ph'], client_email_cc: [], client_email_bcc: [] },
  { id: 'c3', name: 'Zeta', client_email_recipients: [], client_email_cc: [], client_email_bcc: ['audit@zeta.ph'] },
  { id: 'c4', name: 'BadCo', client_email_recipients: ['not-an-email'], client_email_cc: [], client_email_bcc: [] },
]
const sites: CoverageSiteInput[] = [
  // c1 site with its OWN list — reachable even though client is unconfigured
  { id: 'd1', name: 'Store 149', status: 'operational', client_id: 'c1', email: null, client_email_recipients: ['sm-north@mcdo.ph'] },
  // c1 site with nothing — unreachable
  { id: 'd2', name: 'SM Fairview', status: 'operational', client_id: 'c1', email: 'site2@mcdo.ph', client_email_recipients: [] },
  // c2 site inheriting the client list
  { id: 'd3', name: 'Abiva HQ', status: 'single_post', client_id: 'c2', email: null, client_email_recipients: null },
  // orphan site, no client link
  { id: 'd4', name: 'Orphan Post', status: 'operational', client_id: null, email: null, client_email_recipients: [] },
]
const incidents: CoverageIncidentInput[] = [
  { detachment_id: 'd1', created_at: '2026-08-01T00:00:00Z' },
  { detachment_id: 'd2', created_at: '2026-08-10T00:00:00Z' },
  { detachment_id: 'd2', created_at: '2026-08-12T00:00:00Z' },
  { detachment_id: null, created_at: '2026-08-12T00:00:00Z' }, // detachment deleted — counted nowhere
]

describe('buildCoverage', () => {
  const { clientRows, siteRows, stats } = buildCoverage(clients, sites, incidents)

  it('marks a client covered when ANY external list is non-empty (recipients, cc, or bcc)', () => {
    const byId = new Map(clientRows.map((r) => [r.id, r]))
    expect(byId.get('c1')!.covered).toBe(false)
    expect(byId.get('c2')!.covered).toBe(true)
    expect(byId.get('c3')!.covered).toBe(true) // bcc-only still counts
    expect(byId.get('c4')!.covered).toBe(true) // has an address on file, even if invalid — invalid is its own warning
  })

  it('reports invalid addresses per client', () => {
    const bad = clientRows.find((r) => r.id === 'c4')!
    expect(bad.invalid).toEqual(['not-an-email'])
  })

  it('computes per-client site + incident rollups', () => {
    const mcdo = clientRows.find((r) => r.id === 'c1')!
    expect(mcdo.activeSites).toBe(2)
    expect(mcdo.uncoveredSites).toBe(1)        // d2 only; d1 has its own list
    expect(mcdo.sitesWithOwnList).toBe(1)
    expect(mcdo.incidents).toBe(3)
    expect(mcdo.incidentsAtUncovered).toBe(2)  // the two d2 incidents
    expect(mcdo.lastIncidentAt).toBe('2026-08-12T00:00:00Z')
  })

  it('sorts clients worst-first: incidentsAtUncovered desc, uncoveredSites desc, name asc', () => {
    expect(clientRows[0].id).toBe('c1')
  })

  it('site rows: own-list, inherited, and unreachable are distinguished', () => {
    const byId = new Map(siteRows.map((r) => [r.id, r]))
    expect(byId.get('d1')!).toMatchObject({ toReachable: true, inherited: false, effectiveRecipients: ['sm-north@mcdo.ph'] })
    expect(byId.get('d2')!).toMatchObject({ toReachable: false, detachmentEmail: 'site2@mcdo.ph' })
    expect(byId.get('d3')!).toMatchObject({ toReachable: true, inherited: true, effectiveRecipients: ['ops@abiva.ph'], clientName: 'Abiva' })
    expect(byId.get('d4')!).toMatchObject({ toReachable: false, clientId: null, clientName: null })
  })

  it('stats add up', () => {
    expect(stats).toEqual({
      clientsCovered: 3, clientsTotal: 4,
      sitesReachable: 2, sitesTotal: 4,
      incidentsAtUncovered: 2, incidentsTotal: 3, // the null-detachment incident is excluded entirely
    })
  })
})

describe('filters', () => {
  const { clientRows, siteRows } = buildCoverage(clients, sites, incidents)
  it('filterClientRows: coverage pill + name search', () => {
    expect(filterClientRows(clientRows, { cov: 'missing', q: '' }).map((r) => r.id)).toEqual(['c1'])
    expect(filterClientRows(clientRows, { cov: 'all', q: 'abi' }).map((r) => r.id)).toEqual(['c2'])
  })
  it('filterSiteRows: coverage pill + search + client filter', () => {
    expect(filterSiteRows(siteRows, { cov: 'missing', q: '', client: '' }).map((r) => r.id).sort()).toEqual(['d2', 'd4'])
    expect(filterSiteRows(siteRows, { cov: 'all', q: '', client: 'c1' }).map((r) => r.id).sort()).toEqual(['d1', 'd2'])
    expect(filterSiteRows(siteRows, { cov: 'all', q: 'orphan', client: '' }).map((r) => r.id)).toEqual(['d4'])
  })

  it('filterClientRows: an unrecognized cov value (e.g. an unvalidated ?cov= from the CSV route) behaves as "all", not "missing"', () => {
    expect(filterClientRows(clientRows, { cov: '', q: '' }).map((r) => r.id).sort()).toEqual(['c1', 'c2', 'c3', 'c4'])
  })
})
