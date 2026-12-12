// lib/biometrics/violations/index.ts
export type { DetectedViolation, SuccessiveDOContext } from './dar-blind'
export { detectExcessiveIO, detectSuccessiveDO, detectWorkdayPattern } from './dar-blind'
export type { DarRow, ReliefCoverageRow, DetachmentShiftTimes } from './dar-coupled'
export type { DetectedViolation as CoupledDetectedViolation } from './dar-coupled'
export {
  phtAt, prescribedHoursFor, indexDarByGuardKey,
  detectTardiness, detectNoTimeIn, detectNoTimeOut, detectWrongIO,
  detectUndertime, detectReliefLateArrival, detectEquitableDayOffViolation,
} from './dar-coupled'
