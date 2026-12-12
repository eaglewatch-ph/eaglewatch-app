import { describe, it, expect } from 'vitest'
import { clusterDetachments } from '@/lib/demand/grouping'
import type { DetachmentRef, SupervisorAssignment } from '@/lib/demand/types'

const det = (id: string, name: string, area: 'NCR' | 'Luzon' = 'NCR'): DetachmentRef =>
  ({ id, name, area, reliever_ratio: '5:1' })

// `clusterDetachments` anchors on the detachment-side `position`, not the
// employee's master employee_type — see the comment in lib/demand/grouping.ts.
// So fixtures must set position='Security Assistant' for the SA branch to fire.
const sa = (det_id: string, emp_id: string): SupervisorAssignment =>
  ({ detachment_id: det_id, employee_id: emp_id, employee_type: 'sa', position: 'Security Assistant' })

const dc = (det_id: string, emp_id: string): SupervisorAssignment =>
  ({ detachment_id: det_id, employee_id: emp_id, employee_type: 'supervisor', position: 'Detachment Commander' })

describe('clusterDetachments', () => {
  it('merges detachments sharing the same SA into one cluster', () => {
    const detachments = [det('d1', 'Abiva'), det('d2', 'Hiyas')]
    const assignments = [sa('d1', 'sa1'), sa('d2', 'sa1')]
    const clusters = clusterDetachments(detachments, assignments)
    expect(clusters).toHaveLength(1)
    expect(clusters[0].detachmentIds.sort()).toEqual(['d1', 'd2'])
    expect(clusters[0].label).toBe('Abiva / Hiyas')
  })

  it('sorts cluster member names alphabetically in the label', () => {
    const detachments = [det('d2', 'Zulu'), det('d1', 'Alpha')]
    const assignments = [sa('d1', 'sa1'), sa('d2', 'sa1')]
    const clusters = clusterDetachments(detachments, assignments)
    expect(clusters[0].label).toBe('Alpha / Zulu')
  })

  it('falls back to Detachment Commander when SA is missing', () => {
    const detachments = [det('d1', 'X'), det('d2', 'Y')]
    const assignments = [dc('d1', 'dc1'), dc('d2', 'dc1')]
    const clusters = clusterDetachments(detachments, assignments)
    expect(clusters).toHaveLength(1)
    expect(clusters[0].label).toBe('X / Y')
  })

  it('detachment with neither SA nor DC stands alone', () => {
    const detachments = [det('d1', 'Lonely')]
    const clusters = clusterDetachments(detachments, [])
    expect(clusters).toHaveLength(1)
    expect(clusters[0].detachmentIds).toEqual(['d1'])
    expect(clusters[0].label).toBe('Lonely')
  })

  it('keeps Metro and Province detachments in separate clusters even with same SA', () => {
    const detachments = [det('d1', 'NCR Det', 'NCR'), det('d2', 'Luzon Det', 'Luzon')]
    const assignments = [sa('d1', 'sa1'), sa('d2', 'sa1')]
    const clusters = clusterDetachments(detachments, assignments)
    expect(clusters).toHaveLength(2)
  })

  it('SA assignment wins over DC when both exist', () => {
    const detachments = [det('d1', 'A'), det('d2', 'B')]
    const assignments = [
      sa('d1', 'sa1'),
      sa('d2', 'sa1'),
      dc('d1', 'dc1'),
      dc('d2', 'dc2'),
    ]
    const clusters = clusterDetachments(detachments, assignments)
    expect(clusters).toHaveLength(1)
    expect(clusters[0].key).toBe('sa:sa1:NCR')
  })
})
