'use client'

// app/dashboard/supervisors-portal/movements-requests/SectionExportMenu.tsx
//
// Task 9 — thin ListExportMenu wrapper for the portal's two records tables.
// RSC boundary rule (CLAUDE.md): a Server Component can't pass a closure
// prop to a Client Component, so MovementsSection / RequestsSection hand
// this component plain data (scopeParams + unprefixed filter keys) and it
// builds the `fetchRows` closure itself, importing the 'use server' export
// action + the client-safe export-columns modules directly.

import { ListExportMenu } from '@/components/dashboard/ListExportMenu'
import { exportPortalMovementRows, exportPortalRequestRows } from './export-actions'
import {
  exportColumns as movementExportColumns,
  exportFilename as movementExportFilename,
  type GuardMovementExportRow,
} from '@/app/dashboard/admin/deployment/guard-movement/export-columns'
import {
  exportColumns as requestExportColumns,
  exportFilename as requestExportFilename,
  type GuardRequestExportRow,
} from '@/app/dashboard/admin/deployment/guard-request/export-columns'
import type { RosterScopeParams } from '@/lib/supervisors-portal/scope'
import { todayPHT } from '@/lib/datetime/pht'

type Props =
  | { kind: 'movements'; scopeParams: RosterScopeParams; filters: Record<string, string | undefined> }
  | { kind: 'requests'; scopeParams: RosterScopeParams; filters: Record<string, string | undefined> }

export default function SectionExportMenu(props: Props) {
  if (props.kind === 'movements') {
    return (
      <ListExportMenu<GuardMovementExportRow>
        label="Guard Movements"
        csv={{
          filename: `${movementExportFilename}-${todayPHT()}.csv`,
          columns: movementExportColumns,
          fetchRows: () => exportPortalMovementRows(props.scopeParams, props.filters),
        }}
      />
    )
  }
  return (
    <ListExportMenu<GuardRequestExportRow>
      label="Guard Requests"
      csv={{
        filename: `${requestExportFilename}-${todayPHT()}.csv`,
        columns: requestExportColumns,
        fetchRows: () => exportPortalRequestRows(props.scopeParams, props.filters),
      }}
    />
  )
}
