// app/dashboard/admin/clients/detachments/[id]/supervisors-tab/actions.ts
'use server'

import { revalidatePath } from 'next/cache'
import { createClient } from '@/lib/supabase/server'
import { requireAdmin } from '@/lib/auth'
import { requireSectionEdit } from '@/lib/admin-rbac/require'
import type { Position, Shift } from '@/lib/allowance/types'

export interface UpsertAllowanceInput {
  detachment_id: string
  employee_id: string
  client_subsidized: string | null
  agency_subsidized: string | null
  count_override: number | null
  standard_override: string | null
}

export async function upsertAllowance(
  input: UpsertAllowanceInput
): Promise<{ ok: true } | { error: string }> {
  try {
    await requireAdmin()
    // Role gate + the clients classification axis: a read-only-clients admin
    // passes requireAdmin() but must not mutate.
    const gate = await requireSectionEdit('clients')
    if (!gate.ok) return { error: gate.error }
    const supabase = await createClient()

    // After migration 20260521_020000, writes go through the
    // apply_supervisor_allowance RPC which manages effective_from/to ranges:
    // first write creates an open range, subsequent writes on a different
    // day close the prior range and open a new one (preserving history);
    // same-day writes update in place; no-op writes are skipped.
    const { error } = await (supabase as any).rpc('apply_supervisor_allowance', {
      p_detachment_id:     input.detachment_id,
      p_employee_id:       input.employee_id,
      p_client:            input.client_subsidized,
      p_agency:            input.agency_subsidized,
      p_count_override:    input.count_override,
      p_standard_override: input.standard_override,
    })

    if (error) return { error: error.message }
    revalidatePath(`/dashboard/admin/clients/detachments/${input.detachment_id}`)
    return { ok: true }
  } catch (e: any) {
    return { error: e?.message ?? 'Unknown error' }
  }
}

// ─── Bulk Paste ───────────────────────────────────────────────────────────────

export interface BulkPasteRow {
  guard_code: string
  client_subsidized: string | null
  agency_subsidized: string | null
}

export interface BulkPasteInput {
  detachment_id: string
  rows: BulkPasteRow[]
}

export async function bulkPasteAllowance(
  input: BulkPasteInput
): Promise<{ ok: true; updated: number } | { error: string }> {
  try {
    await requireAdmin()
    const gate = await requireSectionEdit('clients')
    if (!gate.ok) return { error: gate.error }
    const supabase = await createClient()

    if (!input.rows.length) return { ok: true, updated: 0 }

    // Load all supervisors for this detachment with their employee guard codes
    const { data: supRows, error: supErr } = await (supabase as any)
      .from('detachment_supervisors')
      .select('employee_id, employees(guard_code, full_name)')
      .eq('detachment_id', input.detachment_id)

    if (supErr) return { error: supErr.message }

    // Build map: guard_code -> employee_id
    const codeToEmployee = new Map<string, string>()
    for (const s of (supRows ?? []) as any[]) {
      const code = s.employees?.guard_code
      if (code) codeToEmployee.set(String(code), s.employee_id)
    }

    // Load existing allowance rows to preserve count_override + standard_override
    const { data: existingRows } = await (supabase as any)
      .from('detachment_supervisor_allowance')
      .select('employee_id, count_override, standard_override')
      .eq('detachment_id', input.detachment_id)

    const existingMap = new Map<string, { count_override: number | null; standard_override: string | null }>()
    for (const r of (existingRows ?? []) as any[]) {
      existingMap.set(r.employee_id, {
        count_override: r.count_override,
        standard_override: r.standard_override,
      })
    }

    const rpcCalls: Array<{ employee_id: string; client: string | null; agency: string | null; count_override: number | null; standard_override: string | null }> = []
    const unmatched: string[] = []

    for (const row of input.rows) {
      const employeeId = codeToEmployee.get(row.guard_code)
      if (!employeeId) {
        unmatched.push(row.guard_code)
        continue
      }
      const existing = existingMap.get(employeeId)
      rpcCalls.push({
        employee_id: employeeId,
        client: row.client_subsidized,
        agency: row.agency_subsidized,
        count_override: existing?.count_override ?? null,
        standard_override: existing?.standard_override ?? null,
      })
    }

    if (!rpcCalls.length) {
      const unmatchedList = unmatched.slice(0, 5).join(', ')
      return { error: `No matching supervisors found. Unmatched guard codes: ${unmatchedList}${unmatched.length > 5 ? ` (+${unmatched.length - 5} more)` : ''}` }
    }

    // One RPC per row — keeps the effective-dated range logic centralised
    // in the DB function. Small N (typical bulk paste is ≤30 rows).
    for (const call of rpcCalls) {
      const { error: rpcErr } = await (supabase as any).rpc('apply_supervisor_allowance', {
        p_detachment_id:     input.detachment_id,
        p_employee_id:       call.employee_id,
        p_client:            call.client,
        p_agency:            call.agency,
        p_count_override:    call.count_override,
        p_standard_override: call.standard_override,
      })
      if (rpcErr) return { error: rpcErr.message }
    }

    revalidatePath(`/dashboard/admin/clients/detachments/${input.detachment_id}`)
    return { ok: true, updated: rpcCalls.length }
  } catch (e: any) {
    return { error: e?.message ?? 'Unknown error' }
  }
}

// ─── Copy from Detachment ────────────────────────────────────────────────────

export interface CopyFromDetachmentInput {
  target_detachment_id: string
  source_detachment_id: string
}

export interface CopyPreviewRow {
  target_employee_id: string
  target_name: string
  client: string | null
  agency: string | null
}

export async function copyFromDetachment(
  input: CopyFromDetachmentInput
): Promise<{ ok: true; updated: number; preview: CopyPreviewRow[] } | { error: string }> {
  try {
    await requireAdmin()
    const gate = await requireSectionEdit('clients')
    if (!gate.ok) return { error: gate.error }

    if (input.target_detachment_id === input.source_detachment_id) {
      return { error: 'Source and target detachment must be different.' }
    }

    const supabase = await createClient()

    // Load source supervisors with their allowance rows
    const [
      { data: targetSups, error: targetErr },
      { data: sourceSups, error: sourceErr },
    ] = await Promise.all([
      (supabase as any)
        .from('detachment_supervisors')
        .select('employee_id, position, shift, employees(full_name)')
        .eq('detachment_id', input.target_detachment_id),
      (supabase as any)
        .from('detachment_supervisors')
        .select('employee_id, position, shift')
        .eq('detachment_id', input.source_detachment_id),
    ])

    if (targetErr) return { error: targetErr.message }
    if (sourceErr) return { error: sourceErr.message }

    const targetList = (targetSups ?? []) as Array<{ employee_id: string; position: Position; shift: Shift; employees: { full_name: string | null } | null }>
    const sourceList = (sourceSups ?? []) as Array<{ employee_id: string; position: Position; shift: Shift }>

    if (!targetList.length) return { error: 'No supervisors on target detachment.' }
    if (!sourceList.length) return { error: 'No supervisors on source detachment.' }

    // Load source allowance rows
    const { data: sourceAllowance, error: srcAllowanceErr } = await (supabase as any)
      .from('detachment_supervisor_allowance')
      .select('employee_id, client_subsidized, agency_subsidized')
      .eq('detachment_id', input.source_detachment_id)

    if (srcAllowanceErr) return { error: srcAllowanceErr.message }

    const srcAllowanceMap = new Map<string, { client_subsidized: string | null; agency_subsidized: string | null }>()
    for (const r of (sourceAllowance ?? []) as any[]) {
      srcAllowanceMap.set(r.employee_id, {
        client_subsidized: r.client_subsidized,
        agency_subsidized: r.agency_subsidized,
      })
    }

    // Load target existing overrides (to preserve count_override + standard_override)
    const { data: targetAllowance } = await (supabase as any)
      .from('detachment_supervisor_allowance')
      .select('employee_id, count_override, standard_override')
      .eq('detachment_id', input.target_detachment_id)

    const targetOverrideMap = new Map<string, { count_override: number | null; standard_override: string | null }>()
    for (const r of (targetAllowance ?? []) as any[]) {
      targetOverrideMap.set(r.employee_id, {
        count_override: r.count_override,
        standard_override: r.standard_override,
      })
    }

    // Match source -> target by (position, shift).
    // For DC and SA, shift is null — match by position only.
    // For ADC and SIC, match by (position, shift). Ties resolved by insertion order.
    type MatchKey = string  // `${position}__${shift ?? 'any'}`

    function matchKey(position: Position, shift: Shift): MatchKey {
      if (position === 'Detachment Commander' || position === 'Security Assistant') {
        return `${position}__any`
      }
      return `${position}__${shift ?? 'any'}`
    }

    // Group source by match key (preserving order for tie-breaking)
    const sourceByKey = new Map<MatchKey, Array<{ employee_id: string }>>()
    for (const s of sourceList) {
      const key = matchKey(s.position, s.shift)
      if (!sourceByKey.has(key)) sourceByKey.set(key, [])
      sourceByKey.get(key)!.push({ employee_id: s.employee_id })
    }

    // Track consumption index per key
    const sourceConsumedIdx = new Map<MatchKey, number>()

    const rpcCalls: Array<{ employee_id: string; client: string | null; agency: string | null; count_override: number | null; standard_override: string | null }> = []
    const preview: CopyPreviewRow[] = []

    for (const t of targetList) {
      const key = matchKey(t.position, t.shift)
      const sources = sourceByKey.get(key) ?? []
      const idx = sourceConsumedIdx.get(key) ?? 0
      const sourceSup = sources[idx]

      if (!sourceSup) continue  // No matching source, skip this target
      sourceConsumedIdx.set(key, idx + 1)

      const srcAllowance = srcAllowanceMap.get(sourceSup.employee_id)
      const client = srcAllowance?.client_subsidized ?? null
      const agency = srcAllowance?.agency_subsidized ?? null

      const existing = targetOverrideMap.get(t.employee_id)
      rpcCalls.push({
        employee_id: t.employee_id,
        client,
        agency,
        count_override: existing?.count_override ?? null,
        standard_override: existing?.standard_override ?? null,
      })
      preview.push({
        target_employee_id: t.employee_id,
        target_name: t.employees?.full_name ?? '—',
        client,
        agency,
      })
    }

    if (!rpcCalls.length) {
      return { error: 'No matching supervisor roles between the two detachments.' }
    }

    for (const call of rpcCalls) {
      const { error: rpcErr } = await (supabase as any).rpc('apply_supervisor_allowance', {
        p_detachment_id:     input.target_detachment_id,
        p_employee_id:       call.employee_id,
        p_client:            call.client,
        p_agency:            call.agency,
        p_count_override:    call.count_override,
        p_standard_override: call.standard_override,
      })
      if (rpcErr) return { error: rpcErr.message }
    }

    revalidatePath(`/dashboard/admin/clients/detachments/${input.target_detachment_id}`)
    return { ok: true, updated: rpcCalls.length, preview }
  } catch (e: any) {
    return { error: e?.message ?? 'Unknown error' }
  }
}
