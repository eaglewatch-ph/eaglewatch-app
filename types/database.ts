import type { Profile } from './auth'
import type {
  Client, StoreType, PayrollBatch, BillingBatch, Detachment, Store,
  Employee, SaStoreAssignment, AppSetting, IdofEntry, PayrollPeriod,
  TempOutGuard, NotificationSetting,
} from './master-lists'
import type {
  SaSoundoff, GuardSoundoff, SaInspectionSP, SaInspectionSPRow, SaInspectionDet,
  SaCriticalIncident, GuardUIR,
  LeaveApplication, Leave3rdDayStatus, BackToDutyRequest, Beyond12Hours,
  SaAccessibilityReport, AccessibilityReport, DtrEntry,
} from './reports'

// AsRow wraps Insert/Update types with an index signature so Supabase's
// .insert()/.update() accepts objects without excess-property errors.
type AsRow<T> = { [K in keyof T]: T[K] } & { [key: string]: unknown }

export interface Database {
  public: {
    Tables: {
      profiles: {
        Row: AsRow<Profile>
        Insert: AsRow<Omit<Profile, 'created_at'>>
        Update: AsRow<Partial<Omit<Profile, 'id' | 'created_at'>>>
        Relationships: []
      }
      clients: {
        Row: AsRow<Client>
        Insert: AsRow<Omit<Client, 'id' | 'created_at'>>
        Update: AsRow<Partial<Omit<Client, 'id' | 'created_at'>>>
        Relationships: []
      }
      store_types: {
        Row: AsRow<StoreType>
        Insert: AsRow<Omit<StoreType, 'id' | 'created_at'>>
        Update: AsRow<Partial<Omit<StoreType, 'id' | 'created_at'>>>
        Relationships: []
      }
      payroll_batches: {
        Row: AsRow<PayrollBatch>
        Insert: AsRow<Omit<PayrollBatch, 'id' | 'created_at'>>
        Update: AsRow<Partial<Omit<PayrollBatch, 'id' | 'created_at'>>>
        Relationships: []
      }
      billing_batches: {
        Row: AsRow<BillingBatch>
        Insert: AsRow<Omit<BillingBatch, 'id' | 'created_at'>>
        Update: AsRow<Partial<Omit<BillingBatch, 'id' | 'created_at'>>>
        Relationships: []
      }
      detachments: {
        Row: AsRow<Detachment>
        Insert: AsRow<Omit<Detachment, 'id' | 'created_at'>>
        Update: AsRow<Partial<Omit<Detachment, 'id' | 'created_at'>>>
        Relationships: []
      }
      master_sheet_runs: {
        Row: { id: string; trigger: 'cron' | 'manual' | 'import'; triggered_by: string | null; started_at: string; finished_at: string | null; outcome: 'running' | 'ok' | 'failed'; row_count: number | null; error: string | null; kind: 'read' | 'check'; run_seq: number; check_outcome: 'running' | 'ok' | 'failed' | null; published_at: string | null }
        Insert: { id?: string; trigger: 'cron' | 'manual' | 'import'; triggered_by?: string | null; started_at?: string; finished_at?: string | null; outcome?: 'running' | 'ok' | 'failed'; row_count?: number | null; error?: string | null; kind?: 'read' | 'check'; check_outcome?: 'running' | 'ok' | 'failed' | null; published_at?: string | null }
        Update: { finished_at?: string | null; outcome?: 'running' | 'ok' | 'failed'; row_count?: number | null; error?: string | null; check_outcome?: 'running' | 'ok' | 'failed' | null; published_at?: string | null }
        Relationships: []
      }
      master_sheet_rows: {
        Row: { run_id: string; row_number: number; sheet_row_id: string | null; is_live: boolean; name: string; data: unknown }
        Insert: { run_id: string; row_number: number; sheet_row_id?: string | null; is_live: boolean; name: string; data: unknown }
        Update: never
        Relationships: []
      }
      master_sheet_links: {
        Row: { id: string; sheet_row_id: string; detachment_id: string | null; skip_reason: string | null; paired_by: string | null; paired_at: string }
        Insert: never
        Update: never
        Relationships: []
      }
      master_sheet_import_previews: {
        Row: { id: string; run_id: string; created_by: string; created_at: string; expires_at: string; items: unknown; consumed_at: string | null; consumed_run_id: string | null }
        Insert: { id?: string; run_id: string; created_by: string; items: unknown }
        Update: never
        Relationships: []
      }
      master_sheet_import_log: {
        Row: { id: number; preview_id: string | null; detachment_id: string; field: string; old_value: unknown; new_value: unknown; applied_by: string | null; applied_at: string }
        Insert: never
        Update: never
        Relationships: []
      }
      stores: {
        Row: AsRow<Store>
        Insert: AsRow<Omit<Store, 'id' | 'created_at' | 'updated_at'>>
        Update: AsRow<Partial<Omit<Store, 'id' | 'created_at' | 'updated_at'>>>
        Relationships: []
      }
      employees: {
        Row: AsRow<Employee>
        Insert: AsRow<Omit<Employee, 'id' | 'created_at'>>
        Update: AsRow<Partial<Omit<Employee, 'id' | 'created_at'>>>
        Relationships: []
      }
      payroll_periods: {
        Row: AsRow<PayrollPeriod>
        Insert: AsRow<Omit<PayrollPeriod, 'id' | 'created_at'>>
        Update: AsRow<Partial<Omit<PayrollPeriod, 'id' | 'created_at'>>>
        Relationships: []
      }
      idof_entries: {
        Row: AsRow<IdofEntry>
        Insert: AsRow<Omit<IdofEntry, 'id' | 'created_at'>>
        Update: AsRow<Partial<Omit<IdofEntry, 'id' | 'created_at'>>>
        Relationships: []
      }
      detachment_supervisors: {
        Row: { id: string; detachment_id: string; employee_id: string; position: string | null; created_at: string }
        Insert: { id?: string; detachment_id: string; employee_id: string; position?: string | null; created_at?: string }
        Update: { id?: string; detachment_id?: string; employee_id?: string; position?: string | null; created_at?: string }
        Relationships: []
      }
      sa_store_assignments: {
        Row: AsRow<SaStoreAssignment>
        Insert: AsRow<Omit<SaStoreAssignment, 'id' | 'created_at'>>
        Update: AsRow<Partial<Omit<SaStoreAssignment, 'id' | 'created_at'>>>
        Relationships: []
      }
      app_settings: {
        Row: AsRow<AppSetting>
        Insert: AsRow<Omit<AppSetting, 'updated_at'>>
        Update: AsRow<Partial<Omit<AppSetting, 'key'>>>
        Relationships: []
      }
      sa_soundoffs: {
        Row: AsRow<SaSoundoff>
        Insert: AsRow<Omit<SaSoundoff, 'id' | 'submitted_at'>>
        Update: AsRow<Partial<Omit<SaSoundoff, 'id' | 'submitted_at'>>>
        Relationships: []
      }
      guard_soundoffs: {
        Row: AsRow<GuardSoundoff>
        Insert: AsRow<Omit<GuardSoundoff, 'id' | 'submitted_at'>>
        Update: AsRow<Partial<Omit<GuardSoundoff, 'id' | 'submitted_at'>>>
        Relationships: []
      }
      sa_inspections_sp: {
        Row: AsRow<SaInspectionSPRow>
        // inspected_at is GENERATED (428C9 on write): never in Insert/Update.
        Insert: AsRow<Omit<SaInspectionSP, 'id' | 'submitted_at' | 'inspected_at'>>
        Update: AsRow<Partial<Omit<SaInspectionSP, 'id' | 'submitted_at' | 'inspected_at'>>>
        Relationships: []
      }
      sa_inspections_planet_sports_sp: {
        Row: AsRow<SaInspectionSPRow>
        // inspected_at is GENERATED (428C9 on write): never in Insert/Update.
        Insert: AsRow<Omit<SaInspectionSP, 'id' | 'submitted_at' | 'inspected_at'>>
        Update: AsRow<Partial<Omit<SaInspectionSP, 'id' | 'submitted_at' | 'inspected_at'>>>
        Relationships: []
      }
      sa_inspections_planet_sports_det: {
        Row: AsRow<SaInspectionDet>
        Insert: AsRow<Omit<SaInspectionDet, 'id' | 'submitted_at'>>
        Update: AsRow<Partial<Omit<SaInspectionDet, 'id' | 'submitted_at'>>>
        Relationships: []
      }
      sa_inspections_det: {
        Row: AsRow<SaInspectionDet>
        Insert: AsRow<Omit<SaInspectionDet, 'id' | 'submitted_at'>>
        Update: AsRow<Partial<Omit<SaInspectionDet, 'id' | 'submitted_at'>>>
        Relationships: []
      }
      sa_critical_incidents: {
        Row: AsRow<SaCriticalIncident>
        Insert: AsRow<Omit<SaCriticalIncident, 'id' | 'created_at'>>
        Update: AsRow<Partial<Omit<SaCriticalIncident, 'id' | 'created_at'>>>
        Relationships: []
      }
      guard_uirs: {
        Row: AsRow<GuardUIR>
        Insert: AsRow<Omit<GuardUIR, 'id' | 'created_at'>>
        Update: AsRow<Partial<Omit<GuardUIR, 'id' | 'created_at'>>>
        Relationships: []
      }
      leave_applications: {
        Row: AsRow<LeaveApplication>
        Insert: AsRow<Omit<LeaveApplication, 'id' | 'created_at'>>
        Update: AsRow<Partial<Omit<LeaveApplication, 'id' | 'created_at'>>>
        Relationships: []
      }
      leave_3rd_day_status: {
        Row: AsRow<Leave3rdDayStatus>
        Insert: AsRow<Omit<Leave3rdDayStatus, 'id' | 'created_at'>>
        Update: AsRow<Partial<Omit<Leave3rdDayStatus, 'id' | 'created_at'>>>
        Relationships: []
      }
      back_to_duty_requests: {
        Row: AsRow<BackToDutyRequest>
        Insert: AsRow<Omit<BackToDutyRequest, 'id' | 'created_at'>>
        Update: AsRow<Partial<Omit<BackToDutyRequest, 'id' | 'created_at'>>>
        Relationships: []
      }
      beyond_12_hours: {
        Row: AsRow<Beyond12Hours>
        Insert: AsRow<Omit<Beyond12Hours, 'id' | 'created_at'>>
        Update: AsRow<Partial<Omit<Beyond12Hours, 'id' | 'created_at'>>>
        Relationships: []
      }
      sa_accessibility_reports: {
        Row: AsRow<SaAccessibilityReport>
        Insert: AsRow<Omit<SaAccessibilityReport, 'id' | 'created_at'>>
        Update: AsRow<Partial<Omit<SaAccessibilityReport, 'id' | 'created_at'>>>
        Relationships: []
      }
      accessibility_reports: {
        Row: AsRow<AccessibilityReport>
        Insert: AsRow<Omit<AccessibilityReport, 'id' | 'submitted_at'>>
        Update: AsRow<Partial<Omit<AccessibilityReport, 'id' | 'submitted_at'>>>
        Relationships: []
      }
      dtr_entries: {
        Row: AsRow<DtrEntry>
        Insert: AsRow<Omit<DtrEntry, 'id' | 'created_at' | 'updated_at'>>
        Update: AsRow<Partial<Omit<DtrEntry, 'id' | 'created_at' | 'updated_at'>>>
        Relationships: []
      }
      temp_out_guards: {
        Row: AsRow<TempOutGuard>
        Insert: AsRow<Omit<TempOutGuard, 'id' | 'created_at'>>
        Update: AsRow<Partial<Omit<TempOutGuard, 'id' | 'created_at'>>>
        Relationships: []
      }
      notification_settings: {
        Row: AsRow<NotificationSetting>
        Insert: AsRow<Omit<NotificationSetting, 'updated_at'>>
        Update: AsRow<Partial<Omit<NotificationSetting, 'type'>>>
        Relationships: []
      }
    }
    Views: {
      [_ in never]: never
    }
    Functions: {
      get_employee_status_counts: {
        Args: Record<string, never>
        Returns: Array<{ status: string; total: number; non_confirming: number }>
      }
    }
  }
}
