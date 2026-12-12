'use client'

import { MOVEMENT_LABEL } from '@/lib/movements/labels'
import { formatMovementAsAwolUnverified } from '@/lib/movements/labels'
import EmployeeStatusPill from '@/components/status/EmployeeStatusPill'

// Canonical movement-type chip. The same soft status pill is used on every
// guard-movement surface (queue, records, tracker, detail page header,
// employee-profile status badge), so use this component instead of
// hand-rolling pill markup. Colours come from the shared status-pill map.
//
// `asAwolUnverified` (admin tracker only): when the guard's row is in
// `v_overdue_movements` (their leave passed its expected_return), the
// chip swaps to the compound label "AWOL Unverified – From Vacation Leave"
// with the awol_unverified palette. The underlying `type` stays the source
// leave so other consumers of the row still see the canonical
// movement_type.
//
// `wrap` defaults to true: in a wide/unconstrained context the pill stays a
// single line (it's shrink-to-fit), but inside a narrow fixed-width table
// column the long labels ("Emergency Leave", "Under Investigation") wrap
// instead of overflowing into the neighbouring column. This fixes the
// movement/guard column overlap across every Guard Movement table (queue,
// records, new-guards, tracker).
export default function MovementChip({
  type,
  size = 'sm',
  asAwolUnverified = false,
  wrap = true,
}: {
  type: string
  size?: 'sm' | 'md'
  asAwolUnverified?: boolean
  wrap?: boolean
}) {
  const effectiveType = asAwolUnverified ? 'awol_unverified' : type
  const label = asAwolUnverified
    ? formatMovementAsAwolUnverified(type)
    : (MOVEMENT_LABEL[type] ?? type.replace(/_/g, ' '))
  return <EmployeeStatusPill status={effectiveType} label={label} size={size} wrap={wrap || asAwolUnverified} />
}
