import { isDefiniteRefusal } from '@/lib/supabase/idempotency'

// The licence compare-and-swap refusal raised by doc201_manual_record_write, doc201_manual_license_write and
// doc201_apply_renewal when employees.license_expiry_date moved since the caller read it. Matched on code AND exact
// message, and only on a REAL response (a transport failure is never this error). Never log by message (house rule h14).
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function isLicenseChanged(error: any, status: number | undefined): boolean {
  return error?.code === 'P0001' && error?.message === 'doc201_license_changed' && isDefiniteRefusal(error, status)
}
