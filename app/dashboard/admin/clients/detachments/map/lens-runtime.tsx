// app/dashboard/admin/clients/detachments/map/lens-runtime.tsx
'use client'
// Runtime lens contracts (icon builders + popup body) — client-only because they
// import leaflet (transitively) and return JSX. The static metadata
// (LENS_DESCRIPTORS) lives in the pure lens-registry.ts so the server can read it.
import type { MapLensRuntime } from './DetachmentMap'
import { coverageMarkerIcon, coverageClusterIcon } from './coverage-lens'
import { MapPinPopupBody } from './MapPinPopupBody'
import { workforceMarkerIcon, workforceClusterIcon } from './workforce-lens'
import { WorkforceSitePanelTrigger } from './WorkforceSitePanel'
import { troubleMarkerIcon, troubleClusterIcon, TroubleSitePopupBody } from './trouble-lens'
import { experienceMarkerIcon, experienceClusterIcon } from './experience-lens'
import { travelGradeMarkerIcon, travelGradeClusterIcon } from './travel-grade-lens'
import { DRIFT_NOTE } from './drift-badge'
import { driftReconciledNote } from './drift-reconciled-note'

export function makeCoverageRuntime(canRoster: boolean): MapLensRuntime {
  return {
    key: 'coverage',
    markerIcon: (p, mobile, dots) => coverageMarkerIcon(p.status, p.fillColor, p.approximate, p.healthKey ?? 'grey', mobile, dots, p.drift, p.hasDataGap),
    clusterIcon: (children, mobile) => coverageClusterIcon(children, mobile),
    renderBody: (p, h) => (
      <MapPinPopupBody
        facts={p.popup}
        profileHref={`/dashboard/admin/clients/detachments/${p.id}`}
        staffHref={canRoster && p.healthKey === 'red' ? `/dashboard/admin/deployment/roster-builder?detachmentId=${p.id}` : null}
        driftHref={p.drift ? `/dashboard/admin/clients/detachments/${p.id}` : undefined}
        driftNote={p.drift ? driftReconciledNote(DRIFT_NOTE, p.driftReconciledAt) : undefined}
        onOpenCommandCenter={h.openCommandCenter}
        nearby={h.proximity}
      />
    ),
  }
}

export const workforceRuntime: MapLensRuntime = {
  key: 'workforce',
  markerIcon: (p, mobile, _dots) => workforceMarkerIcon(p, mobile),
  clusterIcon: (children, mobile) => workforceClusterIcon(children, mobile),
  renderBody: (p, h) => <WorkforceSitePanelTrigger pin={p} openCommandCenter={h.openCommandCenter} />,
}

export const troubleRuntime: MapLensRuntime = {
  key: 'trouble',
  markerIcon: (p, mobile, _dots) => troubleMarkerIcon(p, mobile),
  clusterIcon: (children, mobile) => troubleClusterIcon(children, mobile),
  renderBody: (p, _h) => <TroubleSitePopupBody pin={p} />,
}

// Experience lens is light by design (no dedicated drawer/panel, unlike workforce) —
// it reuses the generic MapPinPopupBody (same as coverage) since experience-actions.ts
// already builds a ready-to-render popup (avg years · crew count) into `pin.popup`.
export const experienceRuntime: MapLensRuntime = {
  key: 'experience',
  markerIcon: (p, mobile, _dots) => experienceMarkerIcon(p, mobile),
  clusterIcon: (children, mobile) => experienceClusterIcon(children, mobile),
  renderBody: (p, h) => (
    <MapPinPopupBody
      facts={p.popup}
      profileHref={`/dashboard/admin/clients/detachments/${p.id}`}
      onOpenCommandCenter={h.openCommandCenter}
      nearby={h.proximity}
    />
  ),
}

// Travel-grade lens is light like experience — generic MapPinPopupBody over the
// server-built popup (median commute · graded count).
export const travelGradeRuntime: MapLensRuntime = {
  key: 'travel',
  markerIcon: (p, mobile, _dots) => travelGradeMarkerIcon(p, mobile),
  clusterIcon: (children, mobile) => travelGradeClusterIcon(children, mobile),
  renderBody: (p, h) => (
    <MapPinPopupBody
      facts={p.popup}
      profileHref={`/dashboard/admin/clients/detachments/${p.id}`}
      onOpenCommandCenter={h.openCommandCenter}
      nearby={h.proximity}
    />
  ),
}
