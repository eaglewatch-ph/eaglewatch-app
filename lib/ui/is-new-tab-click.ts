/** A modified or non-primary click opens the destination elsewhere: the page the click came from stays mounted. */
export function isNewTabClick(e: { metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean; button: number }): boolean {
  return e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0
}
