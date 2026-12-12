// lib/movements/modal-guard.ts
// The lightweight guard shape passed into movement forms + quick-file.
// Client-safe (zero deps) so any component can import it without dragging
// server-only modules into the bundle.
export type ModalGuard = {
  id: string
  full_name: string
  guard_code: string
  guard_position: string
  detachment_id: string
  /** Populated when chosen via EmployeePicker (avatar); absent on chip/deep-link opens. */
  photo_url?: string | null
}
