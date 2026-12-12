import { describe, expect, it, vi, beforeEach } from 'vitest'
import { render, cleanup } from '@testing-library/react'
import { useEffect } from 'react'
import type { InspectionSettingsBundle } from '@/lib/post-inspections/types'

// RoundWindowsEditor keeps a `knownRev` of its own (the optimistic-concurrency token it last saw). It must be
// remounted for a different detachment, so a rev from detachment A can never carry over to detachment B even if a
// future layout keeps this client component mounted across a navigation. Pinned by a mount counter per detachment.
const mounts = vi.hoisted(() => ({ rw: [] as string[] }))
vi.mock('../RoundWindowsEditor', () => ({
  default: function RoundWindowsEditorStub({ detachmentId }: { detachmentId: string }) {
    // eslint-disable-next-line react-hooks/exhaustive-deps -- mount-only on purpose: a prop change must NOT count, only a real (re)mount does
    useEffect(() => { mounts.rw.push(detachmentId) }, [])
    return <div data-testid="rw" />
  },
}))
vi.mock('../GeneralCard', () => ({ default: () => null }))
vi.mock('../QuadrantBoard', () => ({ default: () => null }))
vi.mock('../AssignmentsEditor', () => ({ default: () => null }))

import SettingsClient from '../SettingsClient'

const bundle = (id: string) => ({
  detachment: { id, name: `Det ${id}` },
  config: { id: `cfg-${id}`, detachment_id: id, round_windows_rev: 3 },
  quadrants: [], quadrantPosts: [], posts: [], assignments: [], roundWindows: [],
}) as unknown as InspectionSettingsBundle

beforeEach(() => { mounts.rw.length = 0; cleanup() })

describe('SettingsClient — per-detachment reset', () => {
  it('a different detachment REMOUNTS the round-windows editor (knownRev resets)', () => {
    const { rerender } = render(<SettingsClient bundle={bundle('det-1')} canEdit />)
    rerender(<SettingsClient bundle={bundle('det-2')} canEdit />)
    expect(mounts.rw).toEqual(['det-1', 'det-2'])
  })

  it('the same detachment does NOT remount it on a re-render (a repaint keeps the editor state)', () => {
    const { rerender } = render(<SettingsClient bundle={bundle('det-1')} canEdit />)
    rerender(<SettingsClient bundle={bundle('det-1')} canEdit={false} />)
    expect(mounts.rw).toEqual(['det-1'])
  })
})
