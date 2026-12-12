export type InspectionKind = 'sp' | 'ps_sp' | 'det' | 'ps_det'
export type InspectionShape = 'sp' | 'det'
export const INSPECTION_KINDS: Record<InspectionKind, { table: string; shape: InspectionShape; clientLabel: string }> = {
  sp:     { table: 'sa_inspections_sp',                shape: 'sp',  clientLabel: "McDonald's" },
  ps_sp:  { table: 'sa_inspections_planet_sports_sp',  shape: 'sp',  clientLabel: 'Planet Sports' },
  det:    { table: 'sa_inspections_det',               shape: 'det', clientLabel: 'Detachment' },
  ps_det: { table: 'sa_inspections_planet_sports_det', shape: 'det', clientLabel: 'Planet Sports' },
}
export function isInspectionKind(s: string): s is InspectionKind {
  return s in INSPECTION_KINDS
}
