// app/dashboard/admin/clients/detachments/map/workforce-context.tsx
'use client'
// Carries the workforce view mode (Today vs a historical range) from
// DetachmentMapView down to the per-site panel, which renders inside the Leaflet
// popup / bottom sheet. React context propagates through react-leaflet's popup
// portal (context is tree-based, not DOM-based), so the panel reads the current
// mode + range without threading props through the lens-agnostic map shell.
import { createContext, useContext } from 'react'
import type { LensPin } from '@/lib/map-lenses/types'

export type WorkforceViewState = {
  mode: 'live' | 'range'
  start: string
  end: string
  // F1: opens the desktop site-roster drawer for the given pin.
  openDrawer?: (pin: LensPin) => void
}

export const WorkforceViewContext = createContext<WorkforceViewState>({ mode: 'live', start: '', end: '' })
export const useWorkforceView = () => useContext(WorkforceViewContext)
