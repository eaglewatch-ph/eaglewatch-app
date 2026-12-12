// lib/master-lists.ts
import type { RelieverRatio } from '@/types/master-lists'

const RATIO_DIVISOR: Record<RelieverRatio, number> = {
  '4:1': 4,
  '5:1': 5,
  '6:1': 6,
}

/**
 * Returns the number of relievers required for a given guard count and ratio.
 * Uses ceiling division: e.g. 7 guards at 5:1 → ceil(7/5) = 2 relievers.
 */
export function getRequiredRelievers(guardCount: number, ratio: RelieverRatio): number {
  if (guardCount <= 0) return 0
  return Math.ceil(guardCount / RATIO_DIVISOR[ratio])
}

/**
 * Returns the net authorized count after applying a weekly reduction.
 * Never returns below zero.
 */
export function getNetAuthorized(authorized: number, reduction: number): number {
  return Math.max(0, authorized - reduction)
}
