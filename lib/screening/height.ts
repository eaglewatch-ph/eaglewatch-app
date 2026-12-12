const CM_PER_FOOT = 30.48
const CM_PER_INCH = 2.54
/** Convert feet/inches to cm. null feet => unknown height (null). null inches => 0. */
export function feetInchesToCm(feet: number | null | undefined, inches: number | null | undefined): number | null {
  if (feet == null) return null
  return feet * CM_PER_FOOT + (inches ?? 0) * CM_PER_INCH
}
/** Convert cm to nearest whole feet/inches (for redisplay in the editor). */
export function cmToFeetInches(cm: number | null | undefined): { feet: number; inches: number } | null {
  if (cm == null) return null
  const totalInches = Math.round(cm / CM_PER_INCH)
  return { feet: Math.floor(totalInches / 12), inches: totalInches % 12 }
}
