// app/dashboard/admin/clients/detachments/map/lens-registry.ts
// Pure lens metadata — NO 'use client', NO leaflet/JSX — so the server page can
// import LENS_DESCRIPTORS to compute accessible lenses (RBAC, Task B6) without
// crossing the client boundary. The runtime icon builders + popup bodies live in
// lens-runtime.tsx ('use client'). Keep this module dependency-free so it imports
// cleanly into both server and client code.
export type LensKey = 'coverage' | 'workforce' | 'trouble' | 'experience' | 'travel'

export type LensDescriptor = {
  key: LensKey
  label: string
  rbacSections: string[] // canViewSection — ANY listed section grants visibility
}

// Static visibility + labels. Coverage = the existing clients-gated map; Workforce
// = the new lens, visible to deployment OR discipline classifications. Experience =
// crew-average-experience-band pin color, visible to deployment OR human-resources
// (rbacSections are `section_key`s from lib/admin-rbac/sections.ts's ADMIN_SECTIONS,
// NOT AdminClassification values — the HR section's key is 'human-resources').
export const LENS_DESCRIPTORS: LensDescriptor[] = [
  { key: 'coverage', label: 'Coverage', rbacSections: ['clients'] },
  { key: 'workforce', label: 'Workforce', rbacSections: ['deployment', 'discipline'] },
  { key: 'trouble', label: 'Trouble', rbacSections: ['deployment', 'manhour', 'discipline'] },
  { key: 'experience', label: 'Experience', rbacSections: ['deployment', 'human-resources'] },
  { key: 'travel', label: 'Travel grade', rbacSections: ['deployment'] },
]
