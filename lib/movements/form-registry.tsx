// Movement type → per-type form component mapping. Used by both the admin
// `NewMovementModal` and the supervisor portal's MovementModal to pick the
// right form once a type has been selected.
//
// Movement types not listed here fall back to the existing generic form
// (effective date / expected return / notes / photos).

import type { ComponentType } from 'react'
import type { MovementFormProps } from '@/app/dashboard/admin/deployment/guard-movement/forms/shared/form-types'

import AwolVerifiedForm from '@/app/dashboard/admin/deployment/guard-movement/forms/AwolVerifiedForm'
import UnderInvestigationForm from '@/app/dashboard/admin/deployment/guard-movement/forms/UnderInvestigationForm'
import SuspensionForm from '@/app/dashboard/admin/deployment/guard-movement/forms/SuspensionForm'
import SickLeaveForm from '@/app/dashboard/admin/deployment/guard-movement/forms/SickLeaveForm'
import EmergencyLeaveForm from '@/app/dashboard/admin/deployment/guard-movement/forms/EmergencyLeaveForm'
import VacationLeaveForm from '@/app/dashboard/admin/deployment/guard-movement/forms/VacationLeaveForm'
import TrainingLeaveForm from '@/app/dashboard/admin/deployment/guard-movement/forms/TrainingLeaveForm'
import PaternityLeaveForm from '@/app/dashboard/admin/deployment/guard-movement/forms/PaternityLeaveForm'
import MaternityLeaveForm from '@/app/dashboard/admin/deployment/guard-movement/forms/MaternityLeaveForm'
import OnDutyBorrowedForm from '@/app/dashboard/admin/deployment/guard-movement/forms/OnDutyBorrowedForm'
import RequestBackToDutyForm from '@/app/dashboard/admin/deployment/guard-movement/forms/RequestBackToDutyForm'
import AssignmentOrderForm from '@/app/dashboard/admin/deployment/guard-movement/forms/AssignmentOrderForm'

// Three thin wrappers fix the AO movementType for each registered key.
const AssignmentOrderEntry = (props: MovementFormProps) =>
  <AssignmentOrderForm {...props} movementType="assignment_order" />
const ForInterviewEntry = (props: MovementFormProps) =>
  <AssignmentOrderForm {...props} movementType="for_interview" />
const ForOjtEntry = (props: MovementFormProps) =>
  <AssignmentOrderForm {...props} movementType="for_ojt" />

export const MOVEMENT_FORM_REGISTRY: Record<string, ComponentType<MovementFormProps>> = {
  assignment_order:        AssignmentOrderEntry,
  for_interview:           ForInterviewEntry,
  for_ojt:                 ForOjtEntry,
  awol_confirmed:          AwolVerifiedForm,
  under_investigation:     UnderInvestigationForm,
  suspended:               SuspensionForm,
  on_sick_leave:           SickLeaveForm,
  on_emergency_leave:      EmergencyLeaveForm,
  on_vacation_leave:       VacationLeaveForm,
  on_training_leave:       TrainingLeaveForm,
  on_paternity_leave:      PaternityLeaveForm,
  on_maternity_leave:      MaternityLeaveForm,
  on_duty_borrowed:        OnDutyBorrowedForm,
  request_back_to_duty:    RequestBackToDutyForm,
}

export function hasTypedForm(movementType: string): boolean {
  return movementType in MOVEMENT_FORM_REGISTRY
}
