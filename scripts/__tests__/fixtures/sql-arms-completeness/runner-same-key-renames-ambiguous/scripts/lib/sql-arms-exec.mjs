// Fixture lib: two renames that share file, function name (both arrows), member and first argument, and differ only in the second.
import fs from 'node:fs'
export const exec = () => 1
export function breakIt(moved, guard) {
  return () => fs.renameSync(moved, guard)
}
export function restoreIt(moved, lockPath) {
  return () => fs.renameSync(moved, lockPath)
}
