import { describe, expect, it } from 'vitest'
import { describeNearest, severityForCluster } from '../gps-misfiled'

const FILED = 'filed-store-id'

describe('describeNearest', () => {
  it('reports a bad pin when the filed store is its own nearest', () => {
    // The [name removed] case: Planet Sports Tagum City pinned in Davao City. Nothing
    // in a thin Mindanao set is closer to the guard than his own post, so the
    // repair is the detachment, never the sound-offs.
    expect(
      describeNearest({
        filed_detachment_id: FILED,
        nearest_detachment_id: FILED,
        nearest_detachment_name: 'Planet Sports Tagum City',
        nearest_km: 42.9,
      }),
    ).toBe('nothing closer than the post itself — check this site’s pin')
  })

  it('names the real store and its distance for a genuine misfile', () => {
    expect(
      describeNearest({
        filed_detachment_id: FILED,
        nearest_detachment_id: 'other-store-id',
        nearest_detachment_name: 'McDo Pulilan',
        nearest_km: 0.04,
      }),
    ).toBe('actually near McDo Pulilan (0.0 km)')
  })

  it('rounds away the decimal once the distance is no longer a walk', () => {
    expect(
      describeNearest({
        filed_detachment_id: FILED,
        nearest_detachment_id: 'other-store-id',
        nearest_detachment_name: 'Planet Sports Veranza Gen San',
        nearest_km: 160.4,
      }),
    ).toBe('actually near Planet Sports Veranza Gen San (160 km)')
  })

  it('omits the distance rather than printing a bare parenthesis', () => {
    expect(
      describeNearest({
        filed_detachment_id: FILED,
        nearest_detachment_id: 'other-store-id',
        nearest_detachment_name: 'McDo Pulilan',
        nearest_km: null,
      }),
    ).toBe('actually near McDo Pulilan')
  })

  it('falls back when no store resolved at all', () => {
    expect(
      describeNearest({
        filed_detachment_id: FILED,
        nearest_detachment_id: null,
        nearest_detachment_name: null,
        nearest_km: null,
      }),
    ).toBe('no nearby store')
  })
})

describe('severityForCluster', () => {
  it('is danger while the guard is still filing', () => {
    expect(severityForCluster({ last_far_date: '2026-08-25' }, '2026-08-27')).toBe('danger')
  })

  it('drops to warn once filing has stopped', () => {
    expect(severityForCluster({ last_far_date: '2026-08-01' }, '2026-08-27')).toBe('warn')
  })

  it('is warn when there is no last date to judge', () => {
    expect(severityForCluster({ last_far_date: null }, '2026-08-27')).toBe('warn')
  })
})
