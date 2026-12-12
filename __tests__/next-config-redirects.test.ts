// __tests__/next-config-redirects.test.ts
import { describe, expect, it } from 'vitest'
import config from '../next.config'
import { INSPECTION_LIST_PATH, SOUNDOFF_PATH } from '@/lib/soundoff/soundoff-inspection-routes'

describe('IDOF hub safety-net redirects', () => {
  it('maps both legacy paths permanently', async () => {
    const r = await (config as { redirects: () => Promise<{ source: string; destination: string; permanent: boolean }[]> }).redirects()
    const want = [
      ['/dashboard/admin/daily-reports', '/dashboard/admin/clients/idof/augmentation'],                        // legacy-path-ok: redirect test
      ['/dashboard/admin/daily-reports/:type/:id', '/dashboard/admin/clients/idof/augmentation/:id'],          // legacy-path-ok: redirect test
      ['/dashboard/admin/daily-reports/:type/:id/export-pdf', '/dashboard/admin/clients/idof/augmentation/:id/export-pdf'], // legacy-path-ok: redirect test
      ['/dashboard/admin/clients/post-proposals', '/dashboard/admin/clients/idof/post-proposals'],             // legacy-path-ok: redirect test
    ]
    for (const [source, destination] of want) {
      expect(r).toContainEqual(expect.objectContaining({ source, destination, permanent: true }))
    }
  })
})

describe('Sound-off & Inspection list moves', () => {
  type R = { source: string; destination: string; permanent: boolean }
  const load = async () => (config as { redirects: () => Promise<R[]> }).redirects()

  it('sends each old list URL to its new home, temporarily', async () => {
    const r = await load()
    const want: [string, string][] = [
      ['/dashboard/reports/securityassistant/mcdonalds/inspection', INSPECTION_LIST_PATH.mcdo], // legacy-path-ok: redirect test
      ['/dashboard/reports/securityassistant/planet-sports/inspection', INSPECTION_LIST_PATH.planet_sports], // legacy-path-ok: redirect test
      ['/dashboard/reports/securityassistant/planet-sports/inspection/det', INSPECTION_LIST_PATH.planet_sports_det], // legacy-path-ok: redirect test
    ]
    for (const [source, destination] of want) {
      expect(r).toContainEqual({ source, destination, permanent: false })
    }
  })

  it('the bare /soundoff/inspection folder (no page of its own) lands on the Sound-off tab, not soundoff/[id]', async () => {
    const r = await load()
    expect(r).toContainEqual({
      source: '/dashboard/reports/securityassistant/soundoff/inspection',
      destination: SOUNDOFF_PATH,
      permanent: false,
    })
  })

  it('sends the retired SA sound-off pages to the Sound-off tab and its new form, temporarily', async () => {
    const r = await load()
    const want: [string, string][] = [
      ['/dashboard/reports/sa-soundoff', SOUNDOFF_PATH], // legacy-path-ok: redirect test
      ['/dashboard/reports/sa-soundoff/new', `${SOUNDOFF_PATH}/new`], // legacy-path-ok: redirect test
    ]
    for (const [source, destination] of want) {
      expect(r).toContainEqual({ source, destination, permanent: false })
    }
    // Exact sources only: nothing else lived under the retired folder.
    for (const x of r.filter((x) => x.source.startsWith('/dashboard/reports/sa-soundoff'))) { // legacy-path-ok: redirect test
      expect(x.source).not.toMatch(/[:*(]/)
    }
  })

  it('never wildcards — detail and new pages stay where they are', async () => {
    const r = await load()
    const moved = r.filter((x) => /\/securityassistant\/(mcdonalds|planet-sports)\/inspection/.test(x.source))
    expect(moved).toHaveLength(3)
    for (const x of moved) expect(x.source).not.toMatch(/[:*(]/)
  })
})

describe('Supervisor Accessibility retirement', () => {
  type R = { source: string; destination: string; permanent: boolean }
  const load = async () => (config as { redirects: () => Promise<R[]> }).redirects()
  const BASE = '/dashboard/reports/supervisor/accessibility' // legacy-path-ok: redirect test
  const PORTAL = '/dashboard/supervisors-portal'

  // next.config redirects use path-to-regexp; `:path*` matches zero or more segments.
  const matches = (source: string, url: string) => {
    if (source === url) return true
    if (source.endsWith('/:path*')) {
      const prefix = source.slice(0, -'/:path*'.length)
      return url === prefix || url.startsWith(prefix + '/')
    }
    return false
  }

  it.each([
    BASE,
    `${BASE}/new`,
    `${BASE}/det`,
    `${BASE}/det/new`,
    `${BASE}/0b9f5c1e-1111-4222-8333-444455556666`,
    `${BASE}/det/0b9f5c1e-1111-4222-8333-444455556666`,
  ])('sends %s to the Supervisors Portal, temporarily', async (url) => {
    const r = await load()
    const hit = r.find((x) => matches(x.source, url))
    expect(hit).toEqual({ source: expect.any(String), destination: PORTAL, permanent: false })
  })

  it('leaves the Deployment Accessibility feature alone', async () => {
    const r = await load()
    expect(r.some((x) => matches(x.source, '/dashboard/admin/deployment/accessibility'))).toBe(false)
  })
})
